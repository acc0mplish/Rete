# M2 rename gate preconditions (accepted decisions, 2026-12-26)

- Status: **precondition inventory with accepted decisions (2026-12-26)**.
  The user accepted #35 option A and the recommended defaults in
  `docs/prd/M2-decision-record.md` (D1-D7, P1-P13). This file records the
  accepted values and the factual baseline; accepted decisions do **not** mean
  the code changes are applied. The repository still uses the pre-gate
  `airhand` identifiers, and implementation remains tracked by the M2 issues.
  Entries formerly marked `PROPOSED default` now mark the accepted option and
  keep implementation evidence separate.
- Normative sources: PRD-1 0장 1항 (G1 rename gate), PRD-rest appendix E/F and
  20장, PRD-3 16장 M2 row, M0-issues 7장 (R3-M5/M6/M7).
- Code/config snapshot: commit `5caab5e` (main, 2026-12-26; includes `cafea74`
  and later commits `0d11599`, `104ff91`, `c984fd8`, `a6a9532`, `3cb7d95`,
  `b815a9f`, `acbe5f0`), plus later documentation/CI evidence at `165daa0` /
  `47bddbe` where noted. Decisions were accepted on 2026-12-26; no code change
  is claimed by the decision record.
- Legal and store confirmations are **user-owned and still pending evidence**;
  they are not verified by this inventory, the decision record, or repository
  tests, and no legal conclusion is stated.

## 1. Gate contract and current state

PRD-1 0장 1항 freezes the rename gate as a single, one-shot Rename to Rete
before M2 packaging. Before the gate all code identifiers (including new
crates) keep `airhand`; `rete-*` is post-gate. Gate conditions are:

1. PRD-rest appendix E replacement rows complete, with unresolved rows fixed
   only after the user decides their values. **2026-12-26: the five decision
   rows are accepted and resolved (`docs/prd/M2-decision-record.md`); the
   rename gate itself is not executed.**
2. Trademark and store confirmation complete (user-owned; **still pending
   evidence**, see section 3).
3. M2 rebranding prerequisite: identifiers are read from one build setting
   only (`PRD-3` 16장, appendix F). Documented exceptions: wire strings stay
   frozen, environment variables are dual-read for one major release, and
   signing/derived domain strings are dual-accepted for one major release.

M2 gate evidence named in PRD-3 16장 includes artifact inspection (0 findings
for controller/agent/test builds), capability contract tests, rebranding data
migration verification, macOS notarization and iOS signing completion, and the
identifier single-source check.

Current factual state and remaining gaps against that contract:

- Completed in the current tree (W3): the base desktop build identity is
  `client/build-identity.json`, strictly validated by
  `crates/airhand-module/src/entitlement/build_identity.rs`,
  `crates/airhand-entitlement/src/build_identity*.rs`,
  `client/src-tauri/build.rs`, `client/scripts/build-identity.mjs` and the
  `airhand-build-identity` binary. It drives the generated Rust build constants
  and Tauri product-name/identifier override for base builds. A white-label
  build setting (`AIRHAND_WHITE_LABEL_CONFIG`) is layered on top as an overlay,
  not as a second base source.
- Completed in the current tree (W4/W14): `scripts/mobile/white-label-config.mjs`
  resolves the base identity (`client/build-identity.json`, override
  `AIRHAND_BUILD_IDENTITY` / Gradle `airhand.buildIdentity`) and the optional
  white-label plan (`AIRHAND_WHITE_LABEL_PLAN` emitted by
  `airhand-white-label-build`, assets under `AIRHAND_WHITE_LABEL_ROOT` /
  `AIRHAND_WHITE_LABEL_ASSETS_DIR`, Gradle `airhand.whiteLabelPlan`). Android
  Gradle (`applicationId`, display name, default server, update metadata,
  icon), the iOS build scripts (`xcodebuild` settings and asset staging) and
  `web/src/branding.rs` (`appInfo`, console name, default server, update
  metadata) consume these values; base builds derive the existing `airhand`
  defaults from `client/build-identity.json`.
- Remaining hardcoded/duplicated sites: `crates/airhand-module/src/entitlement/white_label.rs`
  still has `BASE_*` constants (`BASE_DISPLAY_NAME`, `BASE_BUNDLE_ID`,
  `BASE_APPLICATION_ID`, `BASE_DATA_PATH`, `BASE_SERVICE_IDENTIFIER`,
  `BASE_VIRTUAL_DEVICE_IDENTIFIER`) that must stay synchronized with (or be
  derived from) `client/build-identity.json` (the preflight checker validates
  synchronization; derivation cleanup remains M2-05); server paths/config/cert
  SAN and token domains; installer/packaging (`hooks.nsh`, `linux/prerm`,
  release artifact names); signing configuration; updater runtime asset
  templates on Android/iOS (base update asset names now carry a profile ID via
  `b815a9f`; mobile runtime templates and final legacy-compat policy remain);
  release artifact names (`Airhand_<version>_<suffix>`); iOS App Group
  (`group.app.airhand.ios`) and URL scheme `airhand`; `ios/project.yml`
  fallback defaults; Android `namespace` (`app.airhand.android`), debug
  `.debug` suffix, TV banner and in-app icon drawables; web auth realm/log
  text; Cargo package/binary names and `client/index.html`/locale strings.
- Identifier single-source checker: `scripts/ci/check_identity_single_source.py`
  (tests: `scripts/ci/test_identity_single_source.py`) exists as a
  preflight/informational checker (8 checks, `--check` reports 0 unexpected
  occurrences, 24 tests pass). It validates the strict base identity schema,
  Tauri static fallback, `white_label.rs` `BASE_*` synchronization, mobile
  resolver and web branding derivation, derived iOS App Group/URL
  scheme/fallbacks, Android namespace/debug suffix/archive/update template,
  release manifest/staging/artifact names, and hardcoded base-identity literals
  with a frozen wire/persisted allowlist. It is not yet registered in
  `scripts/ci/gates.py`, `.github/workflows/ci.yml` or `docs/ci/CI_GATES.md`,
  and its tests are not CI-wired yet; promoting it and closing the remaining
  ownership gaps is M2-05 scope (no duplicate checker).
- `scripts/ci/check_rename_readiness.py` (tests:
  `scripts/ci/test_rename_readiness.py`) is a read-only preflight/informational
  scanner for PRD-rest appendix E: it reports remaining rename targets, frozen
  wire/persisted strings, and unresolved appendix E decisions. It is not
  registered in `scripts/ci/gates.py` or `.github/workflows/ci.yml` yet, and
  its `--check` mode passes while `airhand` occurrences remain. It also lists
  the discovered signing/derived domain strings (section 2.4 and section 5).
- Rename data-migration helpers exist but are opt-in and leave defaults
  unchanged: server SQLite helper `server/src/db_migrate.rs`
  (`--migrate-db` / `AIRHAND_DB_MIGRATE_FROM`, tests
  `server/tests/db_migrate_cli.rs`, docs `server/DB_MIGRATION.md`, `c984fd8`)
  and audit/grants helper `crates/airhand-audit/src/migrate.rs`
  (`airhand-audit-migrate` CLI, tests `crates/airhand-audit/tests/migration.rs`,
  `a6a9532`). `docs/prd/M2-migration-design.md` (`3cb7d95`) now records the
  accepted decisions (`M2-decision-record.md` D1-D6) while the implementation
  remains unapplied (section 7).
- Android/iOS consumer wiring coverage is limited: the resolver tests
  (`scripts/mobile/white-label-config.test.mjs`) exercise the Node resolver
  only and are not wired into CI; Gradle/Xcode consumer wiring is exercised by
  actual builds, not by automated CI assertions on generated BuildConfig or
  Info.plist identity fields.
- `docs/building.zh-CN.md` is stale after W3 (it lacks the build-identity
  section; the change was kept out for the #39/string-guard baseline process).
  Do not add Chinese lines; the source remains `docs/building.md`.
- macOS release bundles are ad-hoc signed and declared not notarized
  (`client/src-tauri/tauri.macos.conf.json`, `docs/building.md`,
  `.github/workflows/release.yml`). iOS release builds are unsigned/ad-hoc
  (`ios/scripts/build-ipa.sh`; release workflow does not set `TEAM_ID`).
- Android release signing falls back to a throwaway debug key when
  `ANDROID_KEYSTORE_BASE64` is absent (`.github/workflows/release.yml`).
- Base update asset names now include a profile ID (`b815a9f`):
  `client/build-identity.json` template `Airhand_{version}_{profile}_{target}`,
  desktop `full`/`controller`/`agent` profile wiring, mobile base `full`
  default, `release.yml` `full` profile publication with byte-identical legacy
  `Airhand_<version>_<target>` aliases, and `sign-update.mjs` dual manifest
  keys (original `airhand-update-v1` shape; no base `profile` field). The
  accepted decision D6 keeps this baseline compatibility and requires
  profile-qualified canonical assets plus a `full` legacy alias for one major;
  after the rename gate, publish Rete profile-qualified assets plus
  legacy-compatible assets for one major. Implementation is M2-09 (#50); R3-M5
  records the M2 profile-ID asset naming rule (registered 2026-12-26 under
  Epic #40).
- The audit log is already implemented at legacy `airhand` paths
  (`crates/airhand-audit/src/paths.rs`). The accepted decision D3 resolves the
  ambiguity: default `rete` paths with a one-time migration from legacy
  `airhand` paths preserving hash chain, grants and permissions, fail-closed on
  conflict; implementation is tracked by M2-07 (section 2.3).
- Appendix E decision rows are resolved by the 2026-12-26 decision record;
  historical factual gaps are retained in section 7 and section 2.4.

## 2. Appendix E unresolved items and product decisions

Each subsection gives options, the **ACCEPTED decision (2026-12-26,
`docs/prd/M2-decision-record.md`)**, migration/backward-compatibility impact,
and owner. The code baseline still has the pre-gate values; implementation is
tracked separately.

### 2.1 App bundle ID / applicationId scheme (appendix E: ACCEPTED 2026-12-26, option A)

Current values: desktop base `app.airhand.client` (`client/build-identity.json`;
`client/src-tauri/tauri.conf.json` no longer checks in `productName`/`identifier`,
the generated override supplies them), Android base `app.airhand.android`
(`android/app/build.gradle.kts` `namespace` and resolver-derived `applicationId`),
iOS `app.airhand.ios` derived from `bundle_id` (final label `ios`) with
`app.airhand.ios.broadcast` and `app.airhand.ios.tests`, App Group
`group.app.airhand.ios`, URL scheme `airhand` (`ios/project.yml`/scripts).
Appendix E lists iOS as `airhand.ios`·`airhand_ios`; the actual bundle IDs are
`app.airhand.ios*` (the Rust crate/lib is `airhand-ios`/`airhand_ios`).

- Options:
  - A. Keep `app.airhand.*`, `group.app.airhand.ios`, and URL scheme `airhand`
    through the rename gate; rename display strings and internal code names.
  - B. Adopt Rete-branded IDs at the gate (for example the analogous
    `app.rete.client`, `app.rete.android`, `app.rete.ios`, `.broadcast`,
    `group.app.rete.ios`, URL scheme `rete`).
  - C. Dual-track: keep legacy IDs for existing stores/update channels and
    use Rete IDs for new listings.
- **ACCEPTED (2026-12-26, `M2-decision-record.md` D1): A** — keep
  `app.airhand.*`, `group.app.airhand.ios` and URL scheme `airhand` through
  M2 (base `data_path`/container stays with the kept bundle/app identity; no
  package-identity migration). Display names and internal code names change;
  implementation is M2-06/M2-07. Option B remains a separate one-time
  ID/container migration only if chosen later with explicit install/update
  instructions.
- Migration/back-compat impact: package IDs control desktop update identity
  (`client/src-tauri/src/update/install.rs` checks `BUNDLE_ID`), macOS data
  path (`config::path()` uses `BUNDLE_ID`), Android `RELEASE_PACKAGE`,
  Android update-install receiver, iOS App Group/signing/URL scheme, and store
  listings. Changing IDs means existing installs do not auto-update across
  IDs and app data stays in the old container unless migrated. Changing base
  IDs also requires updating `client/build-identity.json` and the duplicated
  `BASE_*` constants and white-label validation in
  `crates/airhand-module/src/entitlement/white_label.rs`.
- Owner/status: User (product/store) accepted 2026-12-26; Tech owns M2-05/M2-06/M2-07
  implementation. Store/trademark confirmations remain pending user evidence.

### 2.2 Server DB filename and migration (appendix E: ACCEPTED 2026-12-26, option A)

Current: default `airhand.db` next to the certificate (`server/src/main.rs`
`default_data_dir`/`AIRHAND_DB` default), schema `user_version` 3
(`server/src/codes.rs`), storing fixed codes, retired codes, and the server
key in `meta`; `AIRHAND_DB` overrides the path; `docs/deploy.md` documents
backing up `data/` and the SQLite `-wal`/`-shm` files. An opt-in one-time
migration helper exists (`server/src/db_migrate.rs`, CLI
`--migrate-db <LEGACY> <TARGET>`, startup hook `AIRHAND_DB_MIGRATE_FROM`, tests
`server/tests/db_migrate_cli.rs`, docs `server/DB_MIGRATION.md`, `c984fd8`);
it snapshots via SQLite online backup, verifies integrity/schema/`user_version`,
publishes atomically, moves legacy files to `.migrated-backup`, and fails
closed when both paths exist. Default filename and env vars are unchanged.

- Options:
  - A. Rename the default to `rete.db` and run a one-time startup migration
    from legacy `airhand.db` when the new file is absent; fail closed or
    require operator action when both exist.
  - B. Keep `airhand.db` through M2 and rename only environment variables or
    documentation.
  - C. Keep both paths writable indefinitely.
- **ACCEPTED (2026-12-26, `M2-decision-record.md` D2): A** — default
  `rete.db` next to the resolved certificate, one-time migration from legacy
  `airhand.db` preserving server key, fixed-code and retired-code tables;
  `RETE_DB` is the primary override and `AIRHAND_DB` remains a one-major
  legacy fallback; conflicts fail closed. Implementation is M2-07; baseline
  default/env remain unchanged today. C risks split-brain state.
- Migration/back-compat impact: opening a fresh database regenerates the
  server key and loses fixed/retired code bindings; migration must preserve
  bytes/tables and handle WAL/SHM. `AIRHAND_DB` remains an override. Docker
  `/data` volume paths in compose/docs change only if the filename changes.
- Owner/status: User (product) accepted 2026-12-26; Tech/Ops owns M2-07
  implementation, rollout and rollback evidence.

### 2.3 Audit log path (appendix E: ACCEPTED 2026-12-26, option A)

Current: `crates/airhand-audit/src/paths.rs` hardcodes
`%ProgramData%\airhand\audit.log`, `/Library/Application Support/airhand/audit.log`,
`/var/lib/airhand/audit.log`, and user-profile `<user data>/airhand/audit.log`,
with `audit.lock` and `grants.log` sidecars. PRD-3 11장 format/storage text
also names these `airhand` paths. Implementation exists before the gate at
legacy paths, so appendix E's two branches conflict; the inventory reading is
that the rename gate needs a migration rule for existing audit data (or an
explicit deferral decision), not a bare path rename. An opt-in migration
helper and operator CLI exist (`crates/airhand-audit/src/migrate.rs`,
`airhand-audit-migrate`, tests `crates/airhand-audit/tests/migration.rs`,
`a6a9532`): they preserve bytes, permissions, grant ledger and hash chain,
stage/fsync/rename with rollback, serialize via active locks, and fail on
conflicts by default. Default paths are unchanged and rename-gate wiring
remains M2-07.

- Options:
  - A. Switch to `rete` directories at the gate with a one-time migration:
    when the new path is absent and the legacy path exists, move/copy
    `audit.log`, `grants.log`, and lock state preserving bytes and OS
    permissions; when both exist, fail or require operator resolution.
  - B. Retain legacy `airhand` paths through M2 and defer the path decision.
  - C. Start a fresh chain at the new path and ignore legacy logs.
- **ACCEPTED (2026-12-26, `M2-decision-record.md` D3): A** — default
  `rete` paths, one-time migration from legacy `airhand` paths preserving
  hash chain, grant ledger and permissions, fail-closed on conflict. PRD-3
  section 11/format table wording was updated to record the accepted rete
  paths and migration rule; implementation is M2-07 and is not claimed done.
  C leaves old 30-day retention data and the grant ledger outside the active
  chain.
- Migration/back-compat impact: audit storage is fail-closed for risky modules
  (`crates/airhand-audit/src/fail_closed.rs`); a wrong path/permission causes
  audit unavailability. Moving the log must preserve the hash chain and
  `grants.log`; renames across filesystems need careful copy + fsync + mode.
- Owner/status: User (security) accepted 2026-12-26; Tech owns M2-07
  implementation and migration/rollback evidence.

### 2.4 Internal identifier wire exposure (appendix E: ACCEPTED 2026-12-26, option C)

Appendix E requires item-by-item wire-exposure classification before rename.
Current findings (`crates/airhand-proto/src/lib.rs`, desktop and mobile code):

| Identifier / group | Current location and exposure | Classification |
|---|---|---|
| `airhand/1`, `airhand-direct/1` | `crates/airhand-proto/src/lib.rs` `ALPN` and `DIRECT_ALPN` | Wire-frozen (direct ALPN is not listed in appendix E; do not rename) |
| Noise prologue, pairing prefix, PAKE identities, session key labels, safety-code derivation: `airhand e2e 9`, `airhand pairing 9`, `airhand controller`, `airhand host`, `airhand control datagram`, `airhand control`, `airhand video`, `airhand bulk`, `airhand files`, `airhand audio`, `airhand safety code` | `crates/airhand-proto/src/handshake.rs`, `crates/airhand-link/src/secure.rs` | Wire-frozen |
| Persisted DPAPI entropy: `airhand control code secret v1`, `airhand saved device code v1`, `airhand host identity v1`, `airhand pairing code v1`, `airhand console identity v1` | `client/src-tauri/src/config.rs` | Persisted compatibility frozen (renaming makes saved secrets unreadable) |
| Signing/derived domains discovered by `scripts/ci/check_rename_readiness.py`: `airhand-approval-v1`, `airhand-approval-poll-v1`, `airhand-approval-register-v1`, `airhand-admin-cert-v1`, `airhand-revocation-v1`, `airhand-policy-v1`, `airhand-entitlement-v1`, `airhand-register-v1`, `airhand-group`, `airhand-update-v1`, `airhand-fixture-*`, generic `airhand-*-vN`, server `airhand resume proof v1`, `airhand resume token v2`, `airhand code secret v1`, `airhand code binding v1`, web session `airhand-web-session\0` / cookie `airhand_auth` | Approval/entitlement/policy/update/server/web code | Rename targets with post-gate 1-major dual acceptance or explicit decision; not wire-frozen; do not rename without explicit decision |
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
- **ACCEPTED (2026-12-26, `M2-decision-record.md` D4): C (conservative
  hybrid)** — freeze `airhand/1`, `airhand-direct/1`, Noise/pairing/PAKE/
  secure-channel labels and persisted DPAPI entropy; rename process-local and
  test-only names; keep persisted OS identifiers (Windows service/registry/
  VDD, macOS helper/device names, FUSE/install paths, single-instance/DPAPI)
  legacy during M2. Generator-discovered derived/signing domains remain
  rename targets with the post-gate 1-major dual-acceptance rule. Implementation
  is M2-05/M2-06/M2-07; no identifier is changed by the decision record.
- Migration/back-compat impact: renamed Windows service/registry/virtual
  display/helper/FUSE/device names can leave orphaned system state or break
  upgrades/uninstallers unless old names are detected and cleaned up; mixed
  old/new single-instance processes may both start. Test-only names have no
  runtime impact.
- Owner/status: Tech owns M2-05/M2-06/M2-07 implementation; accepted
  2026-12-26. Retained legacy identifiers must be added to the single-source
  allowlist with tests.

### 2.5 Build signing settings (appendix E: ACCEPTED 2026-12-26, option A)

Current: Android Gradle properties `airhand.keystore`, `airhand.keyAlias`,
`airhand.keyPassword`, `airhand.keystorePassword`, `airhand.server`,
`airhand.serverFp`, plus `airhand.updateRepo`, `airhand.updatePublicKey`,
`airhand.abis` (`android/app/build.gradle.kts`); matching `AIRHAND_*`
environment variables. Desktop update signing uses
`AIRHAND_UPDATE_PUBLIC_KEY`/`AIRHAND_UPDATE_PRIVATE_KEY`; release CI uses
secrets `ANDROID_KEYSTORE_*`. macOS uses `signingIdentity: "-"`; iOS leaves
`DEVELOPMENT_TEAM` empty and `CODE_SIGN_STYLE: Manual` (`ios/project.yml`).
Related product decisions accepted 2026-12-26 (`M2-decision-record.md`):
code-signing certificate owner is the manufacturer with customer-branded
signing allowed (P4); app-store registration account is manufacturer by
default with a white-label customer account option (P5). Apple credentials,
team ID and provisioning secrets remain externally pending.

- Options:
  - A. Introduce `rete.*`/`RETE_*` build property names with legacy
    `airhand.*`/`AIRHAND_*` fallback for one major; keep key material and
    certificate ownership unchanged until user decides.
  - B. Keep legacy property/env names; only update values and signing
    identities.
  - C. Hard cutover to `rete.*`/`RETE_*` in the same release as the gate.
- **ACCEPTED (2026-12-26, `M2-decision-record.md` D5): A** — `rete.*`/
  `RETE_*` new primary names with `airhand.*`/`AIRHAND_*` one-major fallback;
  keep keystore/key/certificate material unchanged to preserve Android update
  continuity and update-signature trust. Do not move signing key material into
  the repository or docs. Implementation is M2-05/M2-06/M2-10.
- Migration/back-compat impact: changing the Android keystore/key for an
  existing `applicationId` prevents installing updates; changing env/property
  names breaks CI variables, secrets wiring, and local builds unless fallback
  is kept. iOS signing identity/profiles and macOS Developer ID/notarization
  require user-owned credentials; macOS ad-hoc signature changes reset
  permission grants (`docs/building.md`).
- Owner/status: User (certificate/store owner) accepted ownership and naming
  decisions 2026-12-26; Release/Tech owns M2-05/M2-06/M2-10 execution. Apple
  credentials remain external blockers for M2-10 completion.

### 2.6 Update settings and profile-qualified asset names (appendix E: ACCEPTED 2026-12-26, option A; G2 M2)

Current (baseline `b815a9f`): `client/build-identity.json` template
`update_asset_name` is `Airhand_{version}_{profile}_{target}`; desktop
`full`/`controller`/`agent` builds compile their profile feature and mobile
base builds default to `full`; manifest is `Airhand-update.json`; format is
`airhand-update-v1`; desktop and mobile updaters select/verify the compiled
profile's asset
(`client/src-tauri/src/update/*`, `android/.../Update.kt`,
`ios/Airhand/Core/Updater.swift`, `.github/scripts/sign-update.mjs`).
`release.yml` publishes the `full` profile and writes byte-identical legacy
`Airhand_<version>_<target>` aliases; `sign-update.mjs` includes both keys in
the base manifest while keeping the original `airhand-update-v1` shape (no base
`profile` field); `full` updaters accept canonical names first and legacy
aliases as fallback, while `controller`/`agent` accept only their own profile.
White-label desktop builds support brand/profile templates and brand keys;
white-label brand/profile/channel/key checks are unchanged. Release CI does
not run per-brand jobs. The final template/channel/legacy-compat decision and
base `profile`-field choice remain open. R3-M5 profile-ID asset naming has
owner M2-09 (#50, registered 2026-12-26 under Epic #40).

- Options:
  - A. Publish profile-qualified Rete assets at the gate while also publishing
    legacy-compatible `Airhand_<version>_<suffix>` assets (or a bootstrap
    release) for already-installed clients.
  - B. Keep legacy base asset naming through M2; apply profile ID only to
    white-label/multi-profile channels.
  - C. Hard switch asset names; require users to install a new release
    manually.
- **ACCEPTED (2026-12-26, `M2-decision-record.md` D6): A** — profile-qualified
  canonical template + `full` legacy alias for one major; after the rename
  gate, publish Rete profile-qualified assets plus legacy-compatible assets
  for one major, keeping the `b815a9f` baseline compatibility and existing
  `airhand-update-v1`/base manifest contract. C breaks auto-update for
  installed base clients because their updater code searches old names.
- Implementation baseline carried by M2-09: the Current paragraph above
  (`b815a9f`); implementation of the final Rete template/release-note
  compatibility/removal gate remains tracked by M2-09 after M2-06/M2-08/M2-05
  and does not claim completion here.
- Migration/back-compat impact: old desktop/Android/iOS clients only discover
  old asset names and repository paths; ranking/signature verification is
  tied to asset name, repo, and key. Android needs the same signing key across upgrades; iOS
  only opens a release page. Repo/key/channel values move from legacy config
  to build setting fields, but old clients still embed legacy values.
- Owner/status: User (distribution/update policy) accepted 2026-12-26;
  Release/Tech owns M2-09 implementation and compatibility evidence. The
  exact Rete template/legacy removal gate remains an implementation detail
  to document in M2-09 without changing the accepted compatibility rule.

### 2.7 Other remaining single-source decisions (not yet values)

The following implementation-level items remain to make the base identity plus
white-label overlay complete; they are listed with handling in section 4:
environment-variable alias window, signing/derived domain compatibility and
additional discovered domains, audit/server path wiring, app group/URL scheme/
device-name coverage, installer/CI/artifact naming, and base `BASE_*` constant
synchronization. The accepted decisions (D1-D6) fix the product-facing rules;
implementation wiring and evidence remain tracked by M2-05/M2-06/M2-07/M2-09
and are not applied here.
`docs/prd/M2-migration-design.md` (`3cb7d95`) records the accepted decisions
(`M2-decision-record.md` D1-D6) covering server DB, audit/grant paths, updater
profile assets, app/container identities and OS install/service identifiers;
its implementation status remains separate and unapplied at the baseline.

PRD-rest 20장 M2-related items are resolved by the 2026-12-26 decision record
and still tracked in `M2-issues.md` 5장 and `M2-issue-map.md` 5장: (1) web
console Controller Web verification (`media.mic`, `media.camera`,
`input.gamepad`, `app.remote`, `session.direct`): keep the PRD-1 7장 61-module
table and verify in M2-04 (verification itself remains an M2-04 task); (2)
white-label support-platform scope: desktop Windows/macOS/Linux `full`/
`controller` first, mobile later, while existing W4/W14 Android/iOS/web plan
wiring stays. Neither decision claims verification or implementation done.

## 3. Trademark and app-store confirmation checklist

**Owner/status: user-owned. Nothing in this section is legally verified or
confirmed by this repository.** Legal questions should be answered by the
user's qualified counsel; store policy questions by the user in the relevant
store consoles. No legal conclusion is stated here. Product ownership policies
accepted 2026-12-26 (`M2-decision-record.md` P4-P7): code-signing certificate
owner is the manufacturer with customer-branded signing allowed (P4); store
account is manufacturer by default with a white-label customer account option
(P5); support period + one-major update channel/key revocation procedure (P6);
brand update signing keys are separated per brand in release secrets with the
manufacturer as custodian (P7). The actual store/trademark confirmations,
account/team IDs and external Apple credentials remain pending evidence.

| Item | What the user must confirm before the rename gate | Evidence to record |
|---|---|---|
| Product name/trademark | Availability and ownership of the `Rete` word/logo in intended markets and classes; conflicts with existing marks/listings; rights to fork/rename from `Airhand`; attribution/notice handling for upstream MIT work | Counsel search/opinion or registration reference, owner, date, territories/classes, and decision record |
| Visual identity | Rights to the new app icon/logo and any customer-provided white-label assets; no unlicensed marks | Asset provenance/rights record; brand asset source paths |
| App store listings | Which stores/platforms are in scope (Apple App Store/macOS distribution, Google Play, others); whether existing Airhand listings are renamed/transferred or new listings created; whether target bundle/application IDs are available/reserved | Store console confirmation of app IDs/records, listing strategy, account owner, date |
| Store account ownership | App store registration account subject: accepted P5 — manufacturer default, white-label customer account option. Team/organization ownership and access, tax/agreements readiness where applicable remain pending evidence | Account/team ID, owner, access record (not secrets) |
| Signing ownership | Code-signing certificate owner: accepted P4 — manufacturer owner, customer-branded signing allowed; accepted P7 — per-brand update signing keys in release secrets with manufacturer custodian. Apple Developer ID/team, iOS distribution method/profiles, Android release keystore custody remain pending external evidence | Owner, custody procedure, key/certificate reference (no private material in repo/docs) |
| Store metadata/permissions | Store-facing permission/usage descriptions, capabilities (App Group, Broadcast Upload Extension), privacy/data disclosures, export/encryption declarations, regional filings; compare current declared permissions | Store submission checklist and links; note `scripts/ci/check_store_permissions.py` only compares manifests to seeds, not legal/store approval |
| White-label contract precheck (appendix F) | Customer identity and trademark-use permission completed before contract; per-brand signing key ownership/custody accepted P7 (per-brand separated in release secrets, manufacturer custodian; contract precheck record still pending) | Contract/precheck record; per-brand key custody record |

Existing repository facts relevant to the checklist: no store credentials,
store metadata trees (e.g. Fastlane/Play metadata), or signing identities are
committed; release workflow currently produces GitHub Releases artifacts
(generic NSIS, ad-hoc DMG, deb, APK, unsigned IPA) and Docker images. Any
store-specific requirement must be confirmed by the user rather than inferred
from CI.

## 4. Identifier single-source completeness map

The requirement is that identifiers are read from one build setting, except
documented wire-frozen and env/signature-domain compatibility exceptions.
Current implementation has two completed layers (W3 base identity, W4/W14
mobile/web consumption) plus the M4 white-label overlay:

- Base identity (W3): `client/build-identity.json` fields `schema_version`,
  `product_name`, `bundle_id`, `application_id`, `data_path`,
  `service_identifier`, `virtual_device_identifier`, `default_server`,
  `update_channel_prefix`, `update_asset_name`. Validated by
  `crates/airhand-module/src/entitlement/build_identity.rs`,
  `crates/airhand-entitlement/src/build_identity*.rs`,
  `client/src-tauri/build.rs`, `client/scripts/build-identity.mjs` and
  `airhand-build-identity`; it generates Rust constants and the Tauri
  product-name/identifier override for desktop base builds.
- White-label overlay: `crates/airhand-module/src/entitlement/white_label.rs`
  schema/validation (`bundle_id`, `application_id`, `data_path`,
  `service_identifier`, `virtual_device_identifier`, display/theme/assets,
  update channel/template/key ID, default server);
  `crates/airhand-entitlement/src/white_label*.rs` and
  `airhand-white-label-build` emit Rust constants, Tauri override and a plan
  JSON; `client/scripts/white-label*.mjs` and `client/vite.config.ts` feed
  desktop Tauri/Vite. `AIRHAND_WHITE_LABEL_CONFIG` selects the desktop overlay;
  `AIRHAND_WHITE_LABEL_PLAN`, `AIRHAND_WHITE_LABEL_ROOT` (and
  `AIRHAND_WHITE_LABEL_ASSETS_DIR`) select/provide plan and assets for
  mobile/web.
- Mobile/web consumption (W4/W14): `scripts/mobile/white-label-config.mjs`
  resolves `client/build-identity.json` (or `AIRHAND_BUILD_IDENTITY` /
  Gradle `airhand.buildIdentity`) with optional `AIRHAND_WHITE_LABEL_PLAN` /
  Gradle `airhand.whiteLabelPlan` precedence. `android/app/build.gradle.kts`,
  `ios/scripts/build-ipa.sh`/`sim-run.sh` and `web/src/branding.rs` consume the
  resolved values. Base builds therefore no longer duplicate those values in
  those consumer files, but `crates/airhand-module/src/entitlement/white_label.rs`
  still duplicates `BASE_*` constants and requires synchronization/derivation.

| Surface | Current identifier locations (examples) | Status / gap | Completion evidence needed |
|---|---|---|---|
| Desktop Tauri | `client/build-identity.json`; `client/src-tauri/tauri.conf.json` (`productName`/`identifier` absent from checked-in config; generated base/white-label override supplies them; descriptions, icons remain), platform `tauri.*.conf.json`, `Cargo.toml` package/lib/bin `airhand`/`airhand_lib`, `Info.plist` strings, `build_info.rs`, `config.rs` (`BUNDLE_ID`, `DATA_PATH`) | Base productName/identifier + white-label override now generated (W3); `BASE_*` in `white_label.rs` duplicate base values (sync checked by preflight checker; derivation remains); long descriptions/Info.plist/icons/package names not covered | Base+overlay single source; derive `BASE_*`; generated Tauri override/Cargo binary naming; artifact inspection of app name, bundle ID, Info.plist, app-info payload |
| Desktop runtime/system | `winsvc/*` service name uses `SERVICE_IDENTIFIER`, but pipes/events/display text/`Software\Airhand` hardcoded; `single_instance.rs`; `awdl/helper.rs`; `host/virtual_display/device.rs`; mic/camera/terminal env; `clipfiles` FUSE names | Partial constant use; many hardcoded identifiers; accepted D4 keeps persisted OS identifiers legacy during M2 (process-local/test-only names rename; allowlist required) | Single source or explicit derived values for every identifier; upgrade/uninstall migration tests; artifact/runtime inspection |
| Android | `scripts/mobile/white-label-config.mjs` → `android/app/build.gradle.kts` (`applicationId`, `app_name`, default server, update metadata, icon); `android/app/build.gradle.kts` namespace `app.airhand.android`, `airhand.*` props, `archivesName`; `AndroidManifest.xml`; `strings.xml` (UI strings); `app/airhand/android/**` package paths; `Update.kt`/`UpdateManifest.kt` runtime update templates | Base identity + white-label plan consumer wired (W4/W14); `namespace`, debug `.debug` suffix, TV banner/drawables, runtime update templates hardcoded; Gradle consumer wiring not CI-tested; Chinese resources still present; accepted D1 keeps application ID legacy so package-data migration is N/A by default | Gradle reads base+overlay consistently; remaining names derived or allowlisted; APK metadata/signing inspection; consumer wiring test; update-continuity test; keep-legacy data verification |
| iOS | `scripts/mobile/white-label-config.mjs` → `ios/scripts/build-ipa.sh`/`sim-run.sh` (`AIRHAND_BUNDLE_ID`, display name, data path, default server, update metadata, icon/logo staging); `ios/project.yml` bundle IDs/App Group `group.app.airhand.ios`/URL scheme `airhand`/display names/usage strings/TEAM settings/fallback defaults; `SharedStore.swift` App Group fallback/data dir/notification/plist keys; `Updater.swift` asset/User-Agent; `Broadcast/SampleHandler.swift` error domain; `Native.swift` subsystem; `scripts/*` output names | Base identity + plan consumer wired in scripts (W4/W14); accepted D1 keeps App Group/URL scheme legacy through M2; open-project fallback not derived; Xcode consumer wiring not CI-tested; signing mostly ad-hoc/empty | XcodeGen/build consumes base+overlay; keep App Group/URL scheme per D1; signed IPA inspection (bundle IDs, App Group, display name, extension); data migration/App Group test; signing evidence |
| Web | `client/index.html`, `client/src/locales/*`, `web/src/branding.rs` (embedded `client/build-identity.json` base + `AIRHAND_WHITE_LABEL_PLAN` override; `appInfo`, console name, default server, update metadata), `web/src/main.rs` (`AIRHAND_NAME` env), `web/src/console.rs`, `web/src/auth.rs` cookie/session domain, `web/Dockerfile`, `web/docker-compose.yml`, `client/src/lib/app-info.ts` fallback | Base identity and optional plan consumer wired (W4/W14); auth cookie/domain, deploy paths, log text and frontend fallback still hardcoded | Build/deploy reads base+overlay or documented generated output; served app-info HTML/JSON and image metadata inspection; cookie/domain migration decision |
| Server | `server/src/main.rs` (`airhand.db`, `AIRHAND_*`, default cert SAN `airhand,localhost`), `server/src/codes.rs`, `server/src/broker/tokens.rs` domain strings, `server/Cargo.toml`, `docker-compose.yml`, release archives/images | Independent workspace; no build-setting consumer; DB name/audit path/crypto domains/artifact names hardcoded; accepted D2/D3 set `rete.db`/`rete` audit paths with one-time migration and `RETE_DB` primary + `AIRHAND_DB` one-major fallback (implementation M2-07) | Server config source covers DB/domain/artifact identifiers; migration test preserving key/codes; compose/image/artifact inspection |
| Updater | Desktop `update/*` + `client/build-identity.json` `update_channel_prefix`/`update_asset_name`; Android `UpdateManifest.kt`/`Update.kt`; iOS `Updater.swift`; `.github/scripts/sign-update.mjs`; `.github/workflows/release.yml`; `airhand-update-v1`, `Airhand-update.json`, `Airhand_{version}_{profile}_{target}` assets + legacy `Airhand_<version>_<target>` aliases, `AIRHAND_UPDATE_*` | Desktop base template + white-label brand trust wired; `b815a9f` profile-qualified base naming, desktop/mobile profile selection and legacy aliases wired; accepted D6 keeps baseline compatibility and requires Rete profile assets + legacy-compatible assets for one major after the gate (M2-09 implementation remains); white-label branded manifest/runtime template support | All update endpoints read base+overlay; final profile-ID rule verification (M2-09); signed manifest/asset naming tests per platform; old->new compatibility test; release artifact listing |
| Installer/packaging | `client/src-tauri/windows/hooks.nsh` (uninstall/user/VDD keys, firewall/service/UI text), `linux/prerm` (`/usr/bin/airhand`), `tauri.*.conf.json` resources, `release.yml` artifact renames/release notes, Docker image/container names | Hardcoded legacy paths/keys/names; no generated installer identifiers | Installers generated from single source or explicit generated substitutions; install/upgrade/uninstall tests on clean and legacy installations; artifact/package metadata inspection |
| Signing config | `tauri.macos.conf.json` (`signingIdentity: "-"`), `Entitlements.plist`, `ios/project.yml` (`DEVELOPMENT_TEAM`, `CODE_SIGN_*`), `build-ipa.sh`, `android/app/build.gradle.kts` keystore props, release secrets/env, `AIRHAND_UPDATE_*` | Signing settings hardcoded/optional; accepted D5 names (rete.* primary + airhand.* fallback, material unchanged) and P4/P5 ownership policies recorded; macOS not notarized; iOS unsigned; Android debug fallback; Apple credentials pending external | Signed/notarized macOS artifact and signed iOS/Android artifacts; CI logs; no key material in repo |
| Build/CI/tests | `.github/scripts/set-version.mjs` paths; `scripts/ci/run_matrix_cell.py` expects `airhand` binary/deps; `client/scripts/build-identity.mjs`/`white-label*.mjs`; tests/fixtures/golden values asserting `app.airhand.*`/`airhand`; `white_label.rs` validation tied to `BASE_*`; `scripts/mobile/white-label-config.test.mjs` (not CI-wired); `scripts/ci/check_identity_single_source.py` + `test_identity_single_source.py` (preflight; W4 promoted it to the canonical CI gate denominator on 2026-12-26); `scripts/ci/check_rename_readiness.py` + test (preflight only, not a CI gate; unresolved appendix E decisions now 0); `gen_inventory.py --check` needs generated `client/src/lib/riv_web.wasm` | Rename touches CI and tests; remaining ownership gaps listed in section 4/section 7; M2-05 expansion beyond the promoted preflight remains | Extend the existing single-source checker with allowlist/ownership gaps; `BASE_*` derivation; updated tests/fixtures; clean diff and CI pass |

## 5. Remaining identifiers to cover in the single-source build setting

This table inventories identifiers beyond the currently wired W3 base identity
and W4/W14 mobile/web consumption plus the M4 white-label overlay. "Must cover"
means the value is either read from the setting, derived deterministically from
it, or explicitly recorded as a compatibility exception with a frozen value.
Handling below reflects accepted decisions (`M2-decision-record.md`) where
recorded; implementation is **not applied** by this decision record.

| Category | Current identifiers / locations | Accepted handling (implementation not applied) |
|---|---|---|
| Display/product/installer names | `Airhand` in Tauri productName/longDescription/icons; `client/index.html`; `en/ko/zh` locales; Android `app_name` and UI strings; iOS `CFBundleDisplayName`/usage strings; web default name; release notes | Base setting provides product display name; generated/localized strings follow it; keep fixed P8 manufacturer/MIT attribution outside brand override; en/ko are source (zh follows #39) |
| App IDs / app group / URL scheme | Desktop/Android/iOS bundle IDs, iOS App Group, URL scheme `airhand`, Android namespace/package paths; `app.airhand.ios` mismatch with appendix E | Accepted D1: keep `app.airhand.*`, `group.app.airhand.ios`, URL scheme `airhand` through M2; update `BASE_*`/validators/tests for the kept values and derive or explicitly document them; implementation M2-05/M2-06 |
| Data/config/audit/server paths | Desktop bundle/data paths, Windows install dir and virtual display `%ProgramData%\<DATA_PATH>`, Linux `~/.config/airhand`, macOS Application Support `<bundle_id>`; server `airhand.db`; audit `airhand/audit.log` paths; web `/usr/share/airhand/www` | Accepted D2: server default `rete.db`, one-time migration from `airhand.db`, `RETE_DB` primary + `AIRHAND_DB` one-major fallback, fail-closed conflict. Accepted D3: default `rete` audit paths, one-time migration from legacy `airhand` paths preserving hash chain/grants/permissions, fail-closed conflict. Desktop/web paths follow D1 kept IDs; implementation M2-07 |
| OS/system identifiers | Service display/description, `Local\Airhand.Quit`, pipes, `Software\Airhand`, Windows virtual display instance/registry, macOS `app.airhand.awdl` helper, FUSE/mount names, `Airhand Microphone/Camera/Screen`, `TERM_PROGRAM=Airhand`, single-instance names | Accepted D4: freeze wire/persisted compatibility strings; rename process-local/test-only names; keep persisted OS identifiers (Windows service/registry/VDD, macOS helper/device names, FUSE/install paths, single-instance/DPAPI) legacy during M2; record retained identifiers in the allowlist |
| Environment variables / Gradle properties | `AIRHAND_*` across server/web/desktop/Android/iOS/CI; `airhand.*` Gradle props; `ANDROID_*`/`AIRHAND_UPDATE_*` secrets; W3/W4/W14 settings `AIRHAND_BUILD_IDENTITY`, `AIRHAND_WHITE_LABEL_PLAN`, `AIRHAND_WHITE_LABEL_ROOT`, `AIRHAND_WHITE_LABEL_ASSETS_DIR`, `AIRHAND_WHITE_LABEL_CONFIG`, Gradle `airhand.buildIdentity`/`airhand.whiteLabelPlan` | Explicit documented alias table; new names primary, legacy names dual-read for one major; not a single runtime value but a single compatibility contract |
| Build identity / plan settings (W3/W4/W14) | `client/build-identity.json` fields (`schema_version`, `product_name`, `bundle_id`, `application_id`, `data_path`, `service_identifier`, `virtual_device_identifier`, `default_server`, `update_channel_prefix`, `update_asset_name`); binaries `airhand-build-identity`, `airhand-white-label-build`; `scripts/mobile/white-label-config.mjs`; `client/scripts/build-identity.mjs`/`white-label*.mjs`; `web/src/branding.rs` | Treat `client/build-identity.json` as the base setting and `AIRHAND_WHITE_LABEL_PLAN`/plan JSON as its overlay; rename binary/file/tool names with Rust package rename; sync/derive `BASE_*` in `white_label.rs`; include these names in the alias/allowlist contract |
| Wire/signature/derivation domains | Frozen: `airhand/1`, `airhand-direct/1`, `airhand e2e 9`, `airhand pairing 9`, `airhand controller`, `airhand host`, `airhand control datagram`, `airhand control`, `airhand video`, `airhand bulk`, `airhand files`, `airhand audio`, `airhand safety code`; persisted DPAPI entropy `airhand control code secret v1`, `airhand saved device code v1`, `airhand host identity v1`, `airhand pairing code v1`, `airhand console identity v1`. Rename targets discovered by `scripts/ci/check_rename_readiness.py`: `airhand-approval-v1`, `airhand-approval-poll-v1`, `airhand-approval-register-v1`, `airhand-admin-cert-v1`, `airhand-revocation-v1`, `airhand-policy-v1`, `airhand-entitlement-v1`, `airhand-register-v1`, `airhand-group`, `airhand-update-v1`, `airhand-fixture-*`, generic `airhand-*-vN`, server `airhand resume proof v1`/`airhand resume token v2`/`airhand code secret v1`/`airhand code binding v1`; web `airhand-web-session\0`/cookie `airhand_auth` | Centralize constants; keep frozen wire/persisted values unchanged; dual-accept derived/signature domains per PRD and explicit decision; define migration/compat for persisted HMAC/entropy-derived values before renaming; run checker preflight (informational, not CI gate yet) |
| Update config/assets/manifests | `AIRHAND_UPDATE_REPO`/key; Gradle `airhand.updateRepo/updatePublicKey`; base template `client/build-identity.json` `update_asset_name` (`Airhand_{version}_{profile}_{target}`; legacy `full` alias `Airhand_{version}_{target}`); manifest `Airhand-update.json`; format `airhand-update-v1`; temp/staging `.Airhand-update-`/`airhand-update-`; profile ID wired (M2-09 baseline) with base manifest shape unchanged | Accepted D6: profile-qualified canonical template + `full` legacy alias for one major; after the rename gate publish Rete profile-qualified assets plus legacy-compatible assets for one major; keep baseline compatibility (`airhand-update-v1`/base manifest shape); setting covers repo/channel/template/key ID; implementation M2-09 |
| Signing config | Gradle keystore/alias/password props; Apple team/signing identity/notarization/App Group capabilities; update key refs | Accepted D5: `rete.*`/`RETE_*` primary + `airhand.*`/`AIRHAND_*` one-major fallback, key/certificate material unchanged; accepted P4/P5 ownership policies; config keys from setting/CI alias contract, key material external; macOS notarization and iOS signing settings explicit; implementation M2-05/M2-06/M2-10 |
| Web/server deployment | `airhand-server`/`airhand-web` crate/image/container names, compose service names, `/data` files, `Airhand Web` default, cookie, Docker paths | Rename list with aliases (image tags/volumes/cookies) or derive; document deployment migration; update compose/release workflow accordingly |
| Installer/release/CI artifact names | NSIS hook keys/UI text, `Airhand_*` exe/dmg/deb/apk/ipa, `airhand-server_*` archives, `Airhand-update.json`, release notes, `set-version.mjs` paths, CI harness `airhand` binary/deps/test fixtures | Apply accepted rename/generation at gate; under D4 keep persisted OS identifiers (Windows service/registry/VDD, macOS helper/device names, FUSE/install paths, single-instance) legacy during M2; update release workflow and compatibility assets; update CI/tests and keep allowlist explicit |
| White-label base coupling | `crates/airhand-module/src/entitlement/white_label.rs` `BASE_*` constants (duplicate `client/build-identity.json` values; require synchronization), `RESERVED_BRAND_IDS` (`airhand`/`rete`), validation that white-label IDs differ from base, fixtures/tests (`white-label-acme.json`, `M4-entitlement-design.md`) | Derive or strictly synchronize `BASE_*` with `client/build-identity.json`; keep base document as base source and white-label as overlay; update exclusion/reservation rules and fixtures; add regression tests for base + representative white-label builds |

## 6. Ordering, dependencies, and gate evidence

### 6.1 Order

1. **Tracking (before work):** assign dedicated M2 work for each precondition,
   including the profile-ID asset naming rule (R3-M5; owner M2-09 #50) and the
   single-source checker (W4 promoted the existing
   `scripts/ci/check_identity_single_source.py` + tests to the canonical CI
   gate denominator on 2026-12-26; M2-05 owns remaining ownership gaps). The
   decision record (`M2-decision-record.md`) is accepted; implementation
   remains open until the tracked issues close.
2. **User-owned confirmations (gate-blocking):** complete trademark and store
   checks (section 3); D1/D2/D3/D5/D6 and signing/store account ownership
   policies are accepted (`M2-decision-record.md` D1-D6, P4/P5), while
   trademark/store evidence and external credentials remain pending. Record
   owner, date, selected value, and evidence in the task/issue record.
   Trade/legal/store work can run in parallel with technical design, but cannot
   be marked complete by repository checks.
3. **Design/schema (decisions recorded; implementation depends on evidence):**
   finalize one base-identity schema and white-label overlay contract with
   generated-input rules covering section 5, including aliases/exceptions,
   migration rules for persisted state, and profile/brand update namespace.
   Normative PRD text is updated where the accepted decision changes it (for
   example audit paths, signing erratum, appendix E/20장) and implementation
   evidence remains separate.
4. **Implementation and migration (depends on schema):** wire all surfaces in
   section 4; extend the existing `scripts/ci/check_identity_single_source.py`
   (+ `scripts/ci/test_identity_single_source.py`) to close its remaining
   ownership gaps (and decide whether to promote
   `scripts/ci/check_rename_readiness.py` from preflight to gate);
   implement accepted D2/D3/D4/D5/D6 data/config/DB/audit/identifier/update
   changes; wire signing/notarization and release assets; update tests,
   fixtures, and docs.
5. **Verification evidence (depends on implementation):** produce the evidence
   below on the final changed fingerprint; re-run after any change.
6. **Execute the rename gate once, before M2 packaging;** then run M2
   packaging/gate checks. The rename gate is a precondition, not a substitute
   for the other M2 gate items.

### 6.2 Dependency summary

| Precondition | Depends on | Blocks | Required evidence |
|---|---|---|---|
| Trademark/store confirmation | User/counsel/store accounts | Rename gate, M2 packaging | Recorded user confirmation and references (**still pending**, user-owned, not verified here) |
| D1 app/bundle/application IDs | Store/account/signing owner | Setting schema, signing, migrations, updater continuity | Accepted 2026-12-26 (option A, keep legacy IDs through M2); decision record + inspected artifacts for each platform remain M2-06/M2-07 evidence |
| D2 server DB / D3 audit path | D1/scope decision | Rebranding data migration evidence | Accepted 2026-12-26 (option A each); migration and rollback tests preserving key/chain/permissions remain M2-07 evidence |
| D4 internal identifiers | Tech classification | OS/system/installer changes | Accepted 2026-12-26 (option C conservative; process-local/test-only rename only, persisted OS legacy during M2); classification/allowlist table + upgrade/uninstall migration tests remain |
| D5 signing settings/ownership | Certificate/store owner decision | Signing/notarization, Android update key continuity | Accepted 2026-12-26 (option A naming, material unchanged; P4/P5 ownership policies); signed/notarized artifacts + CI logs remain M2-10 evidence (no secrets in repo) |
| D6 update asset/profile naming | D1/D5, distribution policy | Update continuity | Accepted 2026-12-26 (option A canonical profile template + full legacy alias; Rete + legacy-compatible one major); old->new update tests and signed release asset listing remain M2-09 evidence |
| Single-source build setting + checker | D1-D6 schema decisions; existing checker (W4 promoted to canonical 14-gate denominator 2026-12-26); M2-05 remaining gaps | Identifier single-source gate evidence | `scripts/ci/check_identity_single_source.py --check` PASS + `test_identity_single_source.py` PASS + artifact inspection across all surfaces; `BASE_*` derivation test |
| Rename readiness preflight (`scripts/ci/check_rename_readiness.py`) | Appendix E rows + repo tree | Not yet a CI gate; M2-05/M2-06 evidence | `--check` report with 0 scanner/row errors, frozen list, resolved/unresolved decision markers (0 unresolved after 2026-12-26; informational until promoted) |
| macOS notarization / iOS signing | Signing owner/credentials | M2 gate | External Apple credentials/team ID pending; notarized/stapled macOS build, signed iOS IPA, verification logs |
| M2 packaging | Rename gate + other M2 implementation | M2 gate | PRD-3 16장 M2 gate evidence |

### 6.3 Gate evidence package (minimum)

- **Decision record:** every appendix E row either has a named user-confirmed
  value or an explicit recorded decision/deferral; the 2026-12-26 accepted
  decisions are in `docs/prd/M2-decision-record.md` (owner/date/impact/tracking).
- **Trademark/store record:** user-owned confirmation checklist completed with
  references; **not yet completed** (pending user evidence), explicitly marked
  unverified by code until the user signs it.
- **Single-source proof:** base build plus at least one representative
  white-label build from the base identity plus overlay; CI check reports 0
  unallowlisted legacy identifiers; inspect generated Tauri config, `appInfo`
  (desktop/web), package manifests/Info.plist, APK/IPA/deb/NSIS metadata,
  server/web images and configs, updater manifests/assets.
- **Preflight scan:** `python3 scripts/ci/check_rename_readiness.py --check`
  output attached (appendix E rows parsed, frozen list, resolved/unresolved
  decision markers; 0 unresolved after 2026-12-26). It is
  preflight/informational, not a CI gate.
- **Identity single-source gate:** `python3 scripts/ci/check_identity_single_source.py --check --root .`
  output (8 checks, 0 unexpected occurrences) and
  `python3 scripts/ci/test_identity_single_source.py` (24 tests); W4 promoted
  it to the canonical CI gate denominator (14 gates) on 2026-12-26, and M2-05
  tracks remaining ownership gaps and artifact evidence.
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

- Appendix E decision rows were resolved on 2026-12-26 (D1-D6,
  `docs/prd/M2-decision-record.md`); historical factual mismatches below remain
  recorded for implementation. Appendix E iOS row lists
  `airhand.ios`·`airhand_ios`; actual bundle IDs are `app.airhand.ios`,
  `.broadcast`, `.tests` with App Group `group.app.airhand.ios` and URL scheme
  `airhand` (kept legacy through M2 by D1).
- Appendix E says UI locales are `en.ts, zh.ts`; current locales include
  `en.ts`, `ko.ts`, `zh.ts`, and PRD-3 16 says en/ko are the new string source
  while Chinese removal is tracked separately (#39).
- Appendix E omits `airhand-direct/1` (second ALPN), persisted DPAPI entropy
  strings (`airhand control code secret v1`, `airhand saved device code v1`,
  `airhand host identity v1`, `airhand pairing code v1`,
  `airhand console identity v1`) and other frozen secure-channel/pairing labels,
  and the derived domains discovered by `scripts/ci/check_rename_readiness.py`
  (explicit `airhand-*-vN`/`airhand-group`/`airhand-fixture-*`, server
  space-separated domains, web session/cookie), App Group/URL scheme, service/
  pipe/helper/registry/device names, and update manifest filename/format.
- Appendix E lists `airhand-truecolor`, `airhand-begin`, and `airhand-done` as
  internal identifiers, but current occurrences are test/e2e strings only;
  production terminal env sets `COLORTERM=truecolor` and
  `TERM_PROGRAM=Airhand`.
- The audit log is already implemented with `airhand` paths before the gate;
  accepted D3 resolves the wording with default `rete` paths plus a one-time
  migration from legacy `airhand` paths preserving hash chain, grants and
  permissions, fail-closed on conflict. Implementation/verification remains
  M2-07 (section 2.3); code baseline still uses legacy paths.
- R3-M5: profile-ID asset naming for M2 is owned by M2-09 (#50) in this
  inventory and was registered 2026-12-26 under Epic #40. R3-M6 dependency edges
  are recorded as 0 remaining; R3-M7 sequential merge constraint remains
  recorded in M0-issues 3장.
- M4 white-label schema validation is tied to current base identifiers
  (`app.airhand.client`, `app.airhand.android`, `airhand`, `Airhand`,
  `airhand-virtual-display`); `white_label.rs` `BASE_*` constants duplicate
  `client/build-identity.json` and must stay synchronized (or be derived).
  Renaming the base product without updating those constants/validators would
  break white-label validation/tests.
- `scripts/ci/check_identity_single_source.py` (+
  `scripts/ci/test_identity_single_source.py`) implements the identifier
  single-source check (8 checks, `--check` 0 unexpected, 24 tests); W4 promoted
  it to the canonical CI gate denominator (14 gates) on 2026-12-26. M2-05 owns
  the remaining ownership gaps (server/audit/installer/signing/OS identifiers
  and `BASE_*` derivation).
- `scripts/ci/check_rename_readiness.py` and its tests
  (`scripts/ci/test_rename_readiness.py`) exist as preflight/informational
  rename-readiness tooling and are not registered in `scripts/ci/gates.py` or CI.
  After the 2026-12-26 decision record the checker recognizes resolved appendix
  E markers and reports 0 unresolved decisions; remaining occurrence counts are
  informational progress.
- Rename data-migration helpers exist as opt-in APIs/CLIs/tests (`c984fd8`
  server SQLite, `a6a9532` audit/grants) without changing default paths;
  `docs/prd/M2-migration-design.md` (`3cb7d95`) records the accepted decisions
  (`M2-decision-record.md` D1-D6) while implementation remains unapplied.
  Rename-gate wiring and verification are M2-07.
- `docs/building.zh-CN.md` is stale after W3 (build identity section removed
  to preserve the #39/string-guard baseline); do not add Chinese lines.
- Android/Xcode consumer wiring tests: `scripts/mobile/white-label-config.test.mjs`
  tests the resolver only and is not CI-wired; Gradle/Xcode identity output is
  not asserted by CI tests.
- `python3 docs/prd/gen_inventory.py --check` requires the generated
  `client/src/lib/riv_web.wasm` on clean checkouts (`cd client && npm ci
  --no-audit --no-fund && node scripts/build-riv-web.mjs`; CI gates/python-tests
  run this prerequisite).
