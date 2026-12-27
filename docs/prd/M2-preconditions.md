# M2 rename gate preconditions (accepted decisions 2026-12-26; gate executed 2026-12-27)

- Status: **precondition inventory with accepted decisions (2026-12-26); full
  rename gate executed (2026-12-27)**. The user accepted #35 option A and the
  recommended defaults in `docs/prd/M2-decision-record.md` (D1-D7, P1-P13).
  This file records the accepted values, factual state and post-gate status.
  On 2026-12-27 the user ordered `개명 rrgo` and then
  `레거시 유지 필요없음 다바꿔`; all identifiers are now Rete-only
  (`rete-*`/`Rete`) with no legacy app IDs, frozen wire/persisted strings,
  persisted OS exceptions, aliases, fallbacks or dual acceptance. D2/D3, D4,
  D5 and D6 are applied. CI evidence for the rename-gate wave is pending; see
  `docs/prd/M2-06-rename-gate-report.md`. Entries formerly marked
  `PROPOSED default` now mark the accepted option; pre-gate descriptions below
  are historical and all names shown are Rete names.
- Normative sources: PRD-1 0장 1항 (G1 rename gate), PRD-rest appendix E/F and
  20장, PRD-3 16장 M2 row, M0-issues 7장 (R3-M5/M6/M7).
- Code/config snapshot: commit `5caab5e` (main, 2026-12-26; includes `cafea74`
  and later commits `0d11599`, `104ff91`, `c984fd8`, `a6a9532`, `3cb7d95`,
  `b815a9f`, `acbe5f0`), plus later documentation/CI evidence at `165daa0` /
  `47bddbe` where noted. Decisions were accepted on 2026-12-26; no code change
  is claimed by the decision record.
- Legal and store confirmations are **user-owned and still pending evidence**;
  on 2026-12-27 the user directed the rename gate while stating trademark/store
  questions are not yet being considered. This is a user-directed
  deferral/waiver, not a trademark/store confirmation or legal clearance; no
  legal conclusion is stated.

## 1. Gate contract and current state

PRD-1 0장 1항 freezes the rename gate as a single, one-shot Rename to Rete
before M2 packaging. The gate was executed on 2026-12-27 by user order
(`개명 rrgo`), and the same-day `레거시 유지 필요없음 다바꿔` instruction
removed every legacy exception, alias, fallback and dual acceptance. Gate
conditions are:

1. PRD-rest appendix E replacement rows complete. **2026-12-26: the five
   decision rows were accepted and resolved (`docs/prd/M2-decision-record.md`);
   2026-12-27: the rename gate was executed by user order (`개명 rrgo`).**
2. Trademark and store confirmation complete (user-owned). **2026-12-27: user
   directed deferral/waiver; evidence remains pending and unverified (section 3).**
3. M2 rebranding prerequisite: identifiers are read from one build setting
   only (`PRD-3` 16장, appendix F). All identifiers are Rete names with no
   wire/persisted/OS/legacy exceptions.

M2 gate evidence named in PRD-3 16장 includes artifact inspection (0 findings
for controller/agent/test builds), capability contract tests, rebranding data
migration verification, macOS notarization and iOS signing completion, and the
identifier single-source check.

**Post-gate status (2026-12-27):** full rename gate executed by user order;
every identifier is Rete-only. There are no legacy aliases, fallbacks or
exceptions. Rename-gate CI verification and final artifact inspection remain
pending (`M2-06-rename-gate-report.md`). The bullets below retain factual state
and remaining implementation gaps; paths use the post-gate `rete-*` names.

Current factual state and remaining gaps against that contract:

- Completed in the current tree (W3): the base desktop build identity is
  `client/build-identity.json`, strictly validated by
  `crates/rete-module/src/entitlement/build_identity.rs`,
  `crates/rete-entitlement/src/build_identity*.rs`,
  `client/src-tauri/build.rs`, `client/scripts/build-identity.mjs` and the
  `rete-build-identity` binary. It drives the generated Rust build constants
  and Tauri product-name/identifier override for base builds. A white-label
  build setting (`RETE_WHITE_LABEL_CONFIG`) is layered on top as an overlay,
  not as a second base source.
- Completed in the current tree (W4/W14): `scripts/mobile/white-label-config.mjs`
  resolves the base identity (`client/build-identity.json`, override
  `RETE_BUILD_IDENTITY` / Gradle `rete.buildIdentity`) and the optional
  white-label plan (`RETE_WHITE_LABEL_PLAN` emitted by
  `rete-white-label-build`, assets under `RETE_WHITE_LABEL_ROOT` /
  `RETE_WHITE_LABEL_ASSETS_DIR`, Gradle `rete.whiteLabelPlan`). Android
  Gradle (`applicationId`, display name, default server, update metadata,
  icon), the iOS build scripts (`xcodebuild` settings and asset staging) and
  `web/src/branding.rs` (`appInfo`, console name, default server, update
  metadata) consume these values; base builds derive the Rete defaults from
  `client/build-identity.json`.
- Remaining hardcoded/duplicated sites: `crates/rete-module/src/entitlement/white_label.rs`
  still has `BASE_*` constants (`BASE_DISPLAY_NAME`, `BASE_BUNDLE_ID`,
  `BASE_APPLICATION_ID`, `BASE_DATA_PATH`, `BASE_SERVICE_IDENTIFIER`,
  `BASE_VIRTUAL_DEVICE_IDENTIFIER`) that must stay synchronized with (or be
  derived from) `client/build-identity.json` (the preflight checker validates
  synchronization; derivation cleanup remains M2-05); server paths/config/cert
  SAN and token domains; installer/packaging (`hooks.nsh`, `linux/prerm`,
  release artifact names); signing configuration; updater runtime asset
  templates on Android/iOS; iOS App Group (`group.app.rete.ios`) and URL scheme
  `rete`; `ios/project.yml` fallback defaults; Android `namespace`
  (`app.rete.android`), debug `.debug` suffix, TV banner and in-app icon
  drawables; web auth realm/log text; Cargo package/binary names and
  `client/index.html`/locale strings. All use Rete names.
- Identifier single-source checker: `scripts/ci/check_identity_single_source.py`
  (tests: `scripts/ci/test_identity_single_source.py`) exists as a
  preflight/informational checker (8 checks, `--check` reports 0 unexpected
  occurrences, 24 tests pass). It validates the strict base identity schema,
  Tauri static fallback, `white_label.rs` `BASE_*` synchronization, mobile
  resolver and web branding derivation, derived iOS App Group/URL
  scheme/fallbacks, Android namespace/debug suffix/archive/update template,
  release manifest/staging/artifact names, and hardcoded base-identity literals.
  It is not yet registered in `scripts/ci/gates.py`,
  `.github/workflows/ci.yml` or `docs/ci/CI_GATES.md`, and its tests are not
  CI-wired yet; promoting it and closing the remaining ownership gaps is M2-05
  scope (no duplicate checker).
- `scripts/ci/check_rename_readiness.py` (tests:
  `scripts/ci/test_rename_readiness.py`) is a read-only preflight/informational
  scanner for PRD-rest appendix E: it reports remaining rename targets, wire
  identifiers and unresolved appendix E decisions. It is not registered in
  `scripts/ci/gates.py` or `.github/workflows/ci.yml` yet. It also lists the
  discovered signing/derived domain strings (section 2.4 and section 5).
- Rename data-migration helpers exist as explicit operator path-move tools:
  server SQLite helper `server/src/db_migrate.rs` (`--migrate-db` /
  `RETE_DB_MIGRATE_FROM`, tests `server/tests/db_migrate_cli.rs`, docs
  `server/DB_MIGRATION.md`, `c984fd8`) and audit/grants helper
  `crates/rete-audit/src/migrate.rs` (`rete-audit-migrate` CLI, tests
  `crates/rete-audit/tests/migration.rs`, `a6a9532`). D2/D3 default paths are
  implemented (server `rete.db`; audit `rete` paths) with no legacy fallback;
  these helpers remain for explicit migration. `docs/prd/M2-migration-design.md`
  records the current design (section 7).
- Android/iOS consumer wiring coverage is limited: the resolver tests
  (`scripts/mobile/white-label-config.test.mjs`) exercise the Node resolver
  only and are not wired into CI; Gradle/Xcode consumer wiring is exercised by
  actual builds, not by automated CI assertions on generated BuildConfig or
  Info.plist identity fields.
- `docs/building.zh-CN.md` is stale after W3 (it lacks the build-identity
  section; the change was kept out for the #39/string-guard baseline process).
  Its identifiers were updated to Rete names; the source remains
  `docs/building.md`.
- macOS release bundles are ad-hoc signed and declared not notarized
  (`client/src-tauri/tauri.macos.conf.json`, `docs/building.md`,
  `.github/workflows/release.yml`). iOS release builds are unsigned/ad-hoc
  (`ios/scripts/build-ipa.sh`; release workflow does not set `TEAM_ID`).
- Android release signing falls back to a throwaway debug key when
  `ANDROID_KEYSTORE_BASE64` is absent (`.github/workflows/release.yml`).
- Base update asset names include a profile ID:
  `client/build-identity.json` template `Rete_{version}_{profile}_{target}`,
  desktop `full`/`controller`/`agent` profile wiring, mobile base `full`
  default (`Rete_{version}_full_{target}`), `release.yml` publication,
  `Rete-update.json`, and `sign-update.mjs` using format `rete-update-v1`.
  There are no legacy profile-less aliases or dual-accepted formats. Final
  release evidence remains M2-09 (#50); R3-M5 records the M2 profile-ID asset
  naming rule (registered 2026-12-26 under Epic #40).
- The audit log uses `rete` paths (`crates/rete-audit/src/paths.rs`): default
  `%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`,
  `/var/lib/rete/audit.log` and user-data `rete/audit.log`, preserving hash
  chain, grants and permissions; conflicts fail closed. There is no legacy
  path fallback. Rollback/platform evidence remains tracked by M2-07
  (section 2.3).
- Appendix E decision rows are resolved by the 2026-12-26 decision record and
  fully executed on 2026-12-27; historical factual gaps are retained in
  section 7 and section 2.4. See `M2-06-rename-gate-report.md` for row-by-row
  results.

## 2. Appendix E decisions and product decisions

Each subsection gives the **ACCEPTED decision (2026-12-26,
`docs/prd/M2-decision-record.md`)** and the 2026-12-27 full-rename execution
state. Post-gate active values are Rete names only; there are no legacy
exceptions, aliases, fallbacks or dual acceptance.

### 2.1 App bundle ID / applicationId scheme (appendix E: ACCEPTED 2026-12-26; full switch 2026-12-27)

Current values: desktop base `app.rete.client` (`client/build-identity.json`;
`client/src-tauri/tauri.conf.json` no longer checks in `productName`/`identifier`,
the generated override supplies them), Android base `app.rete.android`
(`android/app/build.gradle.kts` `namespace` and resolver-derived `applicationId`),
iOS `app.rete.ios` derived from `bundle_id` (final label `ios`) with
`app.rete.ios.broadcast` and `app.rete.ios.tests`, App Group
`group.app.rete.ios`, URL scheme `rete`, `data_path` `rete` and iOS shared
directory `Rete`.

- **ACCEPTED and executed (2026-12-27):** full switch to Rete app IDs, App
  Group, URL scheme, data path and shared directory; no legacy container alias
  or package-data migration fallback.
- Migration/back-compat impact: package IDs control desktop update identity
  (`client/src-tauri/src/update/install.rs` checks `BUNDLE_ID`), macOS data
  path (`config::path()` uses `BUNDLE_ID`), Android `RELEASE_PACKAGE`,
  Android update-install receiver, iOS App Group/signing/URL scheme, and store
  listings. `client/build-identity.json`, `BASE_*` constants and white-label
  validation in `crates/rete-module/src/entitlement/white_label.rs` use the
  Rete values.
- Owner/status: User (product/store) accepted 2026-12-26; Tech owns M2-05/M2-06/M2-07
  implementation. Store/trademark confirmations remain pending user evidence.

### 2.2 Server DB filename (appendix E: ACCEPTED 2026-12-26; Rete-only 2026-12-27)

Current: default `rete.db` next to the certificate (`server/src/main.rs`
`default_data_dir`/`RETE_DB` default), schema `user_version` 3
(`server/src/codes.rs`), storing fixed codes, retired codes, and the server
key in `meta`; `RETE_DB` is the only override; `docs/deploy.md` documents
backing up `data/` and the SQLite `-wal`/`-shm` files. An explicit operator
migration helper exists (`server/src/db_migrate.rs`, CLI
`--migrate-db <SOURCE> <TARGET>`, startup hook `RETE_DB_MIGRATE_FROM`, tests
`server/tests/db_migrate_cli.rs`, docs `server/DB_MIGRATION.md`, `c984fd8`);
it snapshots via SQLite online backup, verifies integrity/schema/`user_version`,
publishes atomically, moves source files to `.migrated-backup`, and fails
closed when both paths exist.

- **ACCEPTED and executed (2026-12-27):** default `rete.db` next to the
  resolved certificate, `RETE_DB` as the sole override, no legacy filename or
  environment-variable fallback, conflicts fail closed.
- Migration/back-compat impact: opening a fresh database regenerates the
  server key and loses fixed/retired code bindings; explicit path moves must
  preserve bytes/tables and handle WAL/SHM. Docker `/data` volume paths use
  `rete.db`.
- Owner/status: User (product) accepted 2026-12-26; Tech/Ops owns M2-07
  implementation, rollout and rollback evidence.

### 2.3 Audit log path (appendix E: ACCEPTED 2026-12-26; Rete-only 2026-12-27)

Current: `crates/rete-audit/src/paths.rs` uses
`%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`,
`/var/lib/rete/audit.log`, and user-profile `<user data>/rete/audit.log`,
with `audit.lock` and `grants.log` sidecars. PRD-3 11장 format/storage text
names these `rete` paths. An explicit operator migration helper exists
(`crates/rete-audit/src/migrate.rs`, `rete-audit-migrate`, tests
`crates/rete-audit/tests/migration.rs`, `a6a9532`): it preserves bytes,
permissions, grant ledger and hash chain, stages/fsyncs/renames with rollback,
serializes via active locks, and fails on conflicts by default.

- **ACCEPTED and executed (2026-12-27):** `rete` paths only, preserving hash
  chain, grant ledger and permissions; conflict fails closed; no legacy path
  fallback or dual acceptance.
- Migration/back-compat impact: audit storage is fail-closed for risky modules
  (`crates/rete-audit/src/fail_closed.rs`); a wrong path/permission causes
  audit unavailability. Explicit moves must preserve the hash chain and
  `grants.log`; renames across filesystems need careful copy + fsync + mode.
- Owner/status: User (security) accepted 2026-12-26; Tech owns M2-07
  implementation and migration/rollback evidence.

### 2.4 Internal identifiers (appendix E: ACCEPTED 2026-12-26; full switch 2026-12-27)

The 2026-12-27 full rename replaced every internal identifier with Rete names,
with no wire/persisted/OS frozen exceptions:

| Identifier / group | Current Rete value | Location and exposure |
|---|---|---|
| Protocol ALPN | `rete/1`, `rete-direct/1` | `crates/rete-proto/src/lib.rs` `ALPN` and `DIRECT_ALPN` |
| Noise prologue, pairing prefix, PAKE identities, session key labels, safety-code derivation | `rete e2e 9`, `rete pairing 9`, `rete controller`, `rete host`, `rete control datagram`, `rete control`, `rete video`, `rete bulk`, `rete files`, `rete audio`, `rete safety code` | `crates/rete-proto/src/handshake.rs`, `crates/rete-link/src/secure.rs` |
| Persisted DPAPI entropy | `rete control code secret v1`, `rete saved device code v1`, `rete host identity v1`, `rete pairing code v1`, `rete console identity v1` | `client/src-tauri/src/config.rs` |
| Signing/derived domains | `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`, `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*`, generic `rete-*-vN`, server `rete resume proof v1`, `rete resume token v2`, `rete code secret v1`, `rete code binding v1`, web session `rete-web-session\0` / cookie `rete_auth` | Approval/entitlement/policy/update/server/web code |
| Single-instance IPC | `rete.single-instance.{uid}`, `app.rete.single-instance.{uid}`, `Local\Rete.SingleInstance`, `Local\Rete.Activate`, `Local\Rete.*`/`Global\Rete.*` | `client/src-tauri/src/single_instance.rs` |
| Process-local thread names | `rete-clipfiles`, `rete-virtual-display`, `rete-privacy-input`, `rete-mic`, `rete-config`, `rete-clipboard`, `rete-wayland`, `rete-privacy-screens`, `rete-audio`, `rete-inject`, `rete-receive`, `rete-session`, `rete-terminal`, `rete-rt`, `rete-codes` | desktop/Android/iOS/server thread builders |
| Test-only strings | `rete-truecolor`, `rete-begin`, `rete-done` | only tests/e2e assertions (`host/terminal/*`, `e2e.rs`) |
| App-info/OS-visible identifier | `rete-virtual-display` | `BASE_VIRTUAL_DEVICE_IDENTIFIER` in `white_label.rs`; app-info payload and web test |
| Linux clipboard FUSE | `FSName("rete")`, mount dir `rete-clip` | `client/src-tauri/src/clipfiles/linux.rs` |
| Windows virtual display instance/registry/path | `ROOT\RETEVIRTUALDISPLAY\0000`, `SOFTWARE\Rete\VirtualDisplay`, `%ProgramData%\<DATA_PATH>\VirtualDisplay`, installer `RETE_VDDKEY`, privacy image `rete-privacy.png` | `client/src-tauri/src/winsvc/*`, `host/virtual_display/*`, installer |
| Windows service/pipe/event/registry names | service name from `SERVICE_IDENTIFIER`, display text `Rete`, `Local\Rete.Quit`, `\\.\pipe\rete-host-*`, `\\.\pipe\rete-clip-*`, `Software\Rete` | winsvc/installer/upgrade state |
| macOS helper and device names | `app.rete.awdl`, `/Library/PrivilegedHelperTools/app.rete.awdl`, launchd plist/socket, `rete-awdl 1`, bundle ID `app.rete.client`, crash prefix `rete_*.plist`; `Rete Microphone`, `Rete Camera`, `Rete Screen`; `TERM_PROGRAM=Rete` | persisted helper/OS-visible device names |
| Linux binary/install paths | `/usr/bin/rete` in `linux/prerm`; `rete.exe` in `windows/hooks.nsh`, `winsvc/*`; config `~/.config/rete` | installer/package path |

- **ACCEPTED and executed (2026-12-27):** all rows above are Rete names only;
  no frozen wire/persisted exception, no allowlist, no dual acceptance.
- Migration/back-compat impact: mixed old/new versions and legacy persisted
  values are not compatibility targets; upgrade/uninstall tests run against
  Rete names.
- Owner/status: Tech owns M2-05/M2-06/M2-07 implementation; accepted
  2026-12-26, fully executed 2026-12-27.

### 2.5 Build signing settings (appendix E: ACCEPTED 2026-12-26; Rete-only 2026-12-27)

Current: Android Gradle properties `rete.keystore`, `rete.keyAlias`,
`rete.keyPassword`, `rete.keystorePassword`, `rete.server`,
`rete.serverFp`, plus `rete.updateRepo`, `rete.updatePublicKey`,
`rete.abis` (`android/app/build.gradle.kts`); matching `RETE_*` environment
variables. Desktop update signing uses
`RETE_UPDATE_PUBLIC_KEY`/`RETE_UPDATE_PRIVATE_KEY`; release CI uses
`RETE_ANDROID_KEYSTORE_*`/`RETE_ANDROID_KEY_*` secrets. macOS uses
`signingIdentity: "-"`; iOS leaves `DEVELOPMENT_TEAM` empty and
`CODE_SIGN_STYLE: Manual` (`ios/project.yml`). Related product decisions
accepted 2026-12-26 (`M2-decision-record.md`): code-signing certificate owner
is the manufacturer with customer-branded signing allowed (P4); app-store
registration account is manufacturer by default with a white-label customer
account option (P5). Apple credentials, team ID and provisioning secrets remain
externally pending.

- **ACCEPTED and executed (2026-12-27):** `rete.*`/`RETE_*` are the only
  names; legacy build-setting and legacy signing-secret fallbacks are removed. Keystore/key/certificate material is unchanged; no signing key
  material is placed in the repository or docs.
- Migration/back-compat impact: changing the Android keystore/key for an
  existing `applicationId` prevents installing updates; CI variables and local
  builds use only `RETE_*` names. iOS signing identities/profiles and macOS
  Developer ID/notarization require user-owned credentials; macOS ad-hoc
  signature changes reset permission grants (`docs/building.md`).
- Owner/status: User (certificate/store owner) accepted ownership and naming
  decisions 2026-12-26; Release/Tech owns M2-05/M2-06/M2-10 execution. Apple
  credentials remain external blockers for M2-10 completion.

### 2.6 Update settings and profile-qualified asset names (appendix E: ACCEPTED 2026-12-26; Rete-only 2026-12-27)

Current: `client/build-identity.json` template `update_asset_name` is
`Rete_{version}_{profile}_{target}`; desktop `full`/`controller`/`agent`
builds compile their profile feature and mobile base builds default to `full`
(`Rete_{version}_full_{target}`); manifest is `Rete-update.json`; format is
`rete-update-v1`; desktop and mobile updaters select/verify the compiled
profile's asset (`client/src-tauri/src/update/*`, `android/.../Update.kt`,
`ios/Rete/Core/Updater.swift`, `.github/scripts/sign-update.mjs`).
`release.yml` publishes the profile-qualified assets and the single manifest;
there are no legacy alias assets, no profile-less `full` alias and no
dual-accepted manifest format. `RETE_UPDATE_REPO` and Gradle `rete.update*`
are the only settings. White-label desktop builds support brand/profile
templates and brand keys; white-label brand/profile/channel/key checks are
unchanged. Release CI does not run per-brand jobs. R3-M5 profile-ID asset
naming has owner M2-09 (#50, registered 2026-12-26 under Epic #40).

- **ACCEPTED and executed (2026-12-27):** `Rete_{version}_{profile}_{target}`,
  `Rete-update.json` and `rete-update-v1` only; no legacy asset aliases,
  compatibility manifest or dual acceptance.
- Implementation baseline carried by M2-09: the Current paragraph above;
  release-note compatibility is unnecessary, and final release evidence remains
  tracked by M2-09 after M2-06/M2-08/M2-05.
- Migration/back-compat impact: all clients, signatures, checksums and
  manifests use the Rete asset family only; other-profile assets cannot
  overwrite another profile. Android keeps the same signing key across
  upgrades; iOS only opens a release page.
- Owner/status: User (distribution/update policy) accepted 2026-12-26;
  Release/Tech owns M2-09 implementation and evidence.

### 2.7 Other remaining single-source decisions (not yet values)

The following implementation-level items remain to make the base identity plus
white-label overlay complete; they are listed with handling in section 4:
signing/derived domain coverage, audit/server path wiring, app group/URL
scheme/device-name coverage, installer/CI/artifact naming, and base `BASE_*`
constant synchronization. The accepted decisions (D1-D6) fix the product-facing
rules; implementation wiring and evidence remain tracked by
M2-05/M2-06/M2-07/M2-09 and were applied by the 2026-12-27 full rename (see
`M2-06-rename-gate-report.md`). `docs/prd/M2-migration-design.md` records the
current Rete-only design.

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
confirmed by this repository.** On 2026-12-27 the user directed the rename gate
(`개명 rrgo`) and stated trademark/store questions are "아직 생각하고 있지도
않음"; this checklist is retained as a follow-up and the rename-gate condition
was waived/deferred by user direction, not confirmed. Legal questions should be
answered by the user's qualified counsel; store policy questions by the user in
the relevant store consoles. No legal conclusion is stated here. Product ownership policies
accepted 2026-12-26 (`M2-decision-record.md` P4-P7): code-signing certificate
owner is the manufacturer with customer-branded signing allowed (P4); store
account is manufacturer by default with a white-label customer account option
(P5); support period + one-major update channel/key revocation procedure (P6);
brand update signing keys are separated per brand in release secrets with the
manufacturer as custodian (P7). The actual store/trademark confirmations,
account/team IDs and external Apple credentials remain pending evidence.

| Item | What the user must confirm (follow-up; rename-gate condition deferred 2026-12-27) | Evidence to record |
|---|---|---|
| Product name/trademark | Availability and ownership of the `Rete` word/logo in intended markets and classes; conflicts with existing marks/listings; rights to fork/rename from `Rete`; attribution/notice handling for upstream MIT work | Counsel search/opinion or registration reference, owner, date, territories/classes, and decision record |
| Visual identity | Rights to the new app icon/logo and any customer-provided white-label assets; no unlicensed marks | Asset provenance/rights record; brand asset source paths |
| App store listings | Which stores/platforms are in scope (Apple App Store/macOS distribution, Google Play, others); whether existing Rete listings are renamed/transferred or new listings created; whether target bundle/application IDs are available/reserved | Store console confirmation of app IDs/records, listing strategy, account owner, date |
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

The requirement is that identifiers are read from one build setting. Current
implementation has two completed layers (W3 base identity, W4/W14 mobile/web
consumption) plus the M4 white-label overlay. All identifiers below use Rete
names; there are no legacy fallbacks or exceptions:

- Base identity (W3): `client/build-identity.json` fields `schema_version`,
  `product_name`, `bundle_id`, `application_id`, `data_path`,
  `service_identifier`, `virtual_device_identifier`, `default_server`,
  `update_channel_prefix`, `update_asset_name`. Validated by
  `crates/rete-module/src/entitlement/build_identity.rs`,
  `crates/rete-entitlement/src/build_identity*.rs`,
  `client/src-tauri/build.rs`, `client/scripts/build-identity.mjs` and
  `rete-build-identity`; it generates Rust constants and the Tauri
  product-name/identifier override for desktop base builds.
- White-label overlay: `crates/rete-module/src/entitlement/white_label.rs`
  schema/validation (`bundle_id`, `application_id`, `data_path`,
  `service_identifier`, `virtual_device_identifier`, display/theme/assets,
  update channel/template/key ID, default server);
  `crates/rete-entitlement/src/white_label*.rs` and
  `rete-white-label-build` emit Rust constants, Tauri override and a plan
  JSON; `client/scripts/white-label*.mjs` and `client/vite.config.ts` feed
  desktop Tauri/Vite. `RETE_WHITE_LABEL_CONFIG` selects the desktop overlay;
  `RETE_WHITE_LABEL_PLAN`, `RETE_WHITE_LABEL_ROOT` (and
  `RETE_WHITE_LABEL_ASSETS_DIR`) select/provide plan and assets for
  mobile/web.
- Mobile/web consumption (W4/W14): `scripts/mobile/white-label-config.mjs`
  resolves `client/build-identity.json` (or `RETE_BUILD_IDENTITY` /
  Gradle `rete.buildIdentity`) with optional `RETE_WHITE_LABEL_PLAN` /
  Gradle `rete.whiteLabelPlan` precedence. `android/app/build.gradle.kts`,
  `ios/scripts/build-ipa.sh`/`sim-run.sh` and `web/src/branding.rs` consume the
  resolved values. Base builds therefore no longer duplicate those values in
  those consumer files, but `crates/rete-module/src/entitlement/white_label.rs`
  still duplicates `BASE_*` constants and requires synchronization/derivation.

| Surface | Identifier locations (all Rete names) | Status / gap after 2026-12-27 full rename | Completion evidence needed |
|---|---|---|---|
| Desktop Tauri | `client/build-identity.json`; `client/src-tauri/tauri.conf.json` (`productName`/`identifier` absent from checked-in config; generated base/white-label override supplies them; descriptions, icons remain), platform `tauri.*.conf.json`, `Cargo.toml` package/lib/bin `rete`/`rete_lib`, `Info.plist` strings, `build_info.rs`, `config.rs` (`BUNDLE_ID`, `DATA_PATH`) | Base productName/identifier + white-label override now generated (W3); package/lib/bin renamed `rete`/`rete_lib`; `BASE_*` in `white_label.rs` duplicate base values (sync checked by preflight checker; derivation remains); long descriptions/Info.plist/icons not covered; CI pending | Base+overlay single source; derive `BASE_*`; generated Tauri override/Cargo binary naming; artifact inspection of app name, bundle ID, Info.plist, app-info payload |
| Desktop runtime/system | `winsvc/*` service name uses `SERVICE_IDENTIFIER`; pipes/events/display text/`Software\Rete`; `single_instance.rs`; `awdl/helper.rs`; `host/virtual_display/device.rs`; mic/camera/terminal env; `clipfiles` FUSE names | Partial constant use; many hardcoded identifiers; D4 full rename executed 2026-12-27 (all persisted OS identifiers use Rete names; no allowlist) | Single source or explicit derived values for every identifier; upgrade/uninstall tests; artifact/runtime inspection |
| Android | `scripts/mobile/white-label-config.mjs` → `android/app/build.gradle.kts` (`applicationId`, `app_name`, default server, update metadata, icon); `android/app/build.gradle.kts` namespace `app.rete.android`, `rete.*` props, `archivesName`; `AndroidManifest.xml`; `strings.xml` (UI strings); `app/rete/android/**` package paths; `Update.kt`/`UpdateManifest.kt` runtime update templates | Base identity + white-label plan consumer wired (W4/W14); `namespace`, debug `.debug` suffix, TV banner/drawables, runtime update templates hardcoded; Gradle consumer wiring not CI-tested; Chinese resources still present; D1 full switch executed 2026-12-27; rename gate pending CI verification | Gradle reads base+overlay consistently; remaining names derived or checked; APK metadata/signing inspection; consumer wiring test; update-continuity test; Rete data/App ID verification |
| iOS | `scripts/mobile/white-label-config.mjs` → `ios/scripts/build-ipa.sh`/`sim-run.sh` (`RETE_BUNDLE_ID`, display name, data path, default server, update metadata, icon/logo staging); `ios/project.yml` bundle IDs/App Group `group.app.rete.ios`/URL scheme `rete`/display names/usage strings/TEAM settings/fallback defaults; `SharedStore.swift` App Group fallback/data dir/notification/plist keys; `Updater.swift` asset/User-Agent; `Broadcast/SampleHandler.swift` error domain; `Native.swift` subsystem; `scripts/*` output names | Base identity + plan consumer wired in scripts (W4/W14); D1 full switch executed 2026-12-27; open-project fallback not derived; Xcode consumer wiring not CI-tested; signing mostly ad-hoc/empty; rename gate pending CI verification | XcodeGen/build consumes base+overlay; signed IPA inspection (bundle IDs, App Group, display name, extension); data/App Group test; signing evidence |
| Web | `client/index.html`, `client/src/locales/*`, `web/src/branding.rs` (embedded `client/build-identity.json` base + `RETE_WHITE_LABEL_PLAN` override; `appInfo`, console name, default server, update metadata), `web/src/main.rs` (`RETE_NAME` env), `web/src/console.rs`, `web/src/auth.rs` cookie/session domain, `web/Dockerfile`, `web/docker-compose.yml`, `client/src/lib/app-info.ts` fallback | Base identity and optional plan consumer wired (W4/W14); auth cookie/domain, deploy paths, log text and frontend fallback renamed/updated by the gate where applicable but integration evidence pending | Build/deploy reads base+overlay or documented generated output; served app-info HTML/JSON and image metadata inspection; cookie/domain verification |
| Server | `server/src/main.rs` (`rete.db` default, `RETE_DB` sole override, default cert SAN `rete,localhost`), `server/src/codes.rs`, `server/src/broker/tokens.rs` domain strings, `server/Cargo.toml`, `docker-compose.yml`, release archives/images | Independent workspace; no build-setting consumer; D2/D3 implemented (`rete.db`/`rete` audit paths, explicit path migration, fail-closed); remaining server integration/artifact/CI evidence pending | Server config source covers DB/domain/artifact identifiers; migration test preserving key/codes; compose/image/artifact inspection |
| Updater | Desktop `update/*` + `client/build-identity.json` `update_channel_prefix`/`update_asset_name`; Android `UpdateManifest.kt`/`Update.kt`; iOS `Updater.swift`; `.github/scripts/sign-update.mjs`; `.github/workflows/release.yml`; `rete-update-v1`, `Rete-update.json`, `Rete_{version}_{profile}_{target}` canonical assets (`full` `Rete_{version}_full_{target}`), `RETE_UPDATE_*`/Gradle `rete.update*` | Desktop base template + white-label brand trust wired; `b815a9f` profile-qualified base naming, desktop/mobile profile selection; D6 full Rete assets executed 2026-12-27 with no legacy aliases; final evidence M2-09/M2-11 pending; white-label branded manifest/runtime template support | All update endpoints read base+overlay; final profile-ID rule verification (M2-09); signed manifest/asset naming tests per platform; release artifact listing |
| Installer/packaging | `client/src-tauri/windows/hooks.nsh` (uninstall/user/VDD keys, firewall/service/UI text), `linux/prerm` (`/usr/bin/rete`), `tauri.*.conf.json` resources, `release.yml` artifact renames/release notes, Docker image/container names (`rete-server`, `rete-web`) | Hardcoded Rete paths/keys/names; no generated installer identifiers | Installers generated from single source or explicit generated substitutions; install/upgrade/uninstall tests; artifact/package metadata inspection |
| Signing config | `tauri.macos.conf.json` (`signingIdentity: "-"`), `Entitlements.plist`, `ios/project.yml` (`DEVELOPMENT_TEAM`, `CODE_SIGN_*`), `build-ipa.sh`, `android/app/build.gradle.kts` keystore props, release secrets/env, `RETE_UPDATE_*` | Signing settings hardcoded/optional; D5 full rename executed (`rete.*`/`RETE_*` only, material unchanged) and P4/P5 ownership policies recorded; macOS not notarized; iOS unsigned; Android debug fallback; Apple credentials pending external; CI pending | Signed/notarized macOS artifact and signed iOS/Android artifacts; CI logs; no key material in repo |
| Build/CI/tests | `.github/scripts/set-version.mjs` paths; `scripts/ci/run_matrix_cell.py` expects `rete` binary/deps; `client/scripts/build-identity.mjs`/`white-label*.mjs`; tests/fixtures/golden values asserting `app.rete.*`/`rete`; `white_label.rs` validation tied to `BASE_*`; `scripts/mobile/white-label-config.test.mjs` (not CI-wired); `scripts/ci/check_identity_single_source.py` + `test_identity_single_source.py` (preflight; W4 promoted it to the canonical CI gate denominator on 2026-12-26); `scripts/ci/check_rename_readiness.py` + test (preflight only, not a CI gate; unresolved appendix E decisions now 0); `gen_inventory.py --check` needs generated `client/src/lib/riv_web.wasm` | Rename gate updates CI/tests/docs; remaining ownership gaps listed in section 4/section 7; final CI evidence pending and M2-05 expansion beyond the promoted preflight remains | Extend the existing single-source checker with ownership gaps; `BASE_*` derivation; updated tests/fixtures; clean diff and CI pass |

## 5. Remaining identifiers to cover in the single-source build setting

This table inventories identifiers beyond the currently wired W3 base identity
and W4/W14 mobile/web consumption plus the M4 white-label overlay. "Must cover"
means the value is read from the setting or derived deterministically from it;
there are no legacy identifiers or alias exceptions. Handling reflects accepted
decisions (`M2-decision-record.md`) and the 2026-12-27 full rename; CI
verification remains pending.

| Category | Current Rete identifiers / locations | Accepted handling (2026-12-27 full rename executed) |
|---|---|---|
| Display/product/installer names | `Rete` in Tauri productName/longDescription/icons; `client/index.html`; `en/ko/zh` locales; Android `app_name` and UI strings; iOS `CFBundleDisplayName`/usage strings; web default name; release notes | Base setting provides product display name; generated/localized strings follow it; keep fixed P8 manufacturer/MIT attribution outside brand override; en/ko/zh are all Rete-named (locale split follows #39) |
| App IDs / app group / URL scheme | Desktop/Android/iOS bundle IDs (`app.rete.*`), iOS App Group `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete`, Android namespace/package paths `app/rete/android/**` | Accepted D1 and executed 2026-12-27: full switch to Rete IDs/App Group/URL scheme/data path/shared directory; no legacy container alias |
| Data/config/audit/server paths | Desktop bundle/data paths, Windows install dir and virtual display `%ProgramData%\<DATA_PATH>`, Linux `~/.config/rete`, macOS Application Support `<bundle_id>`; server `rete.db`; audit `rete/audit.log` paths; web `/usr/share/rete/www` | Accepted D2/D3 implemented with `rete.db` and `rete` audit paths only; explicit operator path moves remain (`RETE_DB_MIGRATE_FROM`, `rete-audit-migrate`); no legacy filename/path fallback; final evidence M2-07/M2-11 pending |
| OS/system identifiers | Service display/description, `Local\Rete.Quit`, pipes, `Software\Rete`, Windows virtual display instance/registry, macOS `app.rete.awdl` helper, FUSE/mount names, `Rete Microphone/Camera/Screen`, `TERM_PROGRAM=Rete`, single-instance names | Accepted D4 full rename executed 2026-12-27: every persisted OS identifier uses Rete names; no allowlist or legacy retention |
| Environment variables / Gradle properties | `RETE_*` across server/web/desktop/Android/iOS/CI; `rete.*` Gradle props; `RETE_ANDROID_*`/`RETE_UPDATE_*` secrets; W3/W4/W14 settings `RETE_BUILD_IDENTITY`, `RETE_WHITE_LABEL_PLAN`, `RETE_WHITE_LABEL_ROOT`, `RETE_WHITE_LABEL_ASSETS_DIR`, `RETE_WHITE_LABEL_CONFIG`, Gradle `rete.buildIdentity`/`rete.whiteLabelPlan` | D5 full rename executed 2026-12-27: `RETE_*`/`rete.*` only; no legacy fallback or dual read; covered by tests |
| Build identity / plan settings (W3/W4/W14) | `client/build-identity.json` fields (`schema_version`, `product_name`, `bundle_id`, `application_id`, `data_path`, `service_identifier`, `virtual_device_identifier`, `default_server`, `update_channel_prefix`, `update_asset_name`); binaries `rete-build-identity`, `rete-white-label-build`; `scripts/mobile/white-label-config.mjs`; `client/scripts/build-identity.mjs`/`white-label*.mjs`; `web/src/branding.rs` | Treat `client/build-identity.json` as the base setting and `RETE_WHITE_LABEL_PLAN`/plan JSON as its overlay; sync/derive `BASE_*` in `white_label.rs`; all identifiers are Rete names |
| Wire/signature/derivation domains | Wire: `rete/1`, `rete-direct/1`, `rete e2e 9`, `rete pairing 9`, `rete controller`, `rete host`, `rete control datagram`, `rete control`, `rete video`, `rete bulk`, `rete files`, `rete audio`, `rete safety code`; DPAPI entropy `rete control code secret v1`, `rete saved device code v1`, `rete host identity v1`, `rete pairing code v1`, `rete console identity v1`; domains: `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`, `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*`, generic `rete-*-vN`, server `rete resume proof v1`/`rete resume token v2`/`rete code secret v1`/`rete code binding v1`; web `rete-web-session\0`/cookie `rete_auth` | Centralize constants; all values are Rete names with no frozen exception or dual acceptance (executed 2026-12-27); checker preflight remains informational |
| Update config/assets/manifests | `RETE_UPDATE_REPO` / key; Gradle `rete.updateRepo/updatePublicKey`; `client/build-identity.json` `update_asset_name` canonical `Rete_{version}_{profile}_{target}` (`full` `Rete_{version}_full_{target}`); manifest `Rete-update.json`; format `rete-update-v1` | Accepted D6 and executed 2026-12-27: Rete profile-qualified assets and manifest only; no legacy alias/double acceptance; release evidence M2-09/M2-11 pending |
| Signing config | Gradle keystore/alias/password props (`rete.*`); Apple team/signing identity/notarization/App Group capabilities; update key refs (`RETE_*`) | Accepted D5 and executed 2026-12-27: `rete.*`/`RETE_*` only, key/certificate material unchanged; P4/P5 ownership policies; macOS notarization and iOS signing settings explicit; final evidence M2-10/M2-11 pending |
| Web/server deployment | `rete-server`/`rete-web` crate/image/container names, compose service names, `/data` files, `Rete Web` default, cookie `rete_auth`, Docker paths | Rete names only; compose/release workflow and deployment docs use the same names |
| Installer/release/CI artifact names | NSIS hook keys/UI text, `Rete_*` exe/dmg/deb/apk/ipa, `rete-server_*` archives, `Rete-update.json`, release notes, `set-version.mjs` paths, CI harness `rete` binary/deps/test fixtures | Full rename executed 2026-12-27: Rete artifact generation only; release workflow/CI tests final evidence pending |
| White-label base coupling | `crates/rete-module/src/entitlement/white_label.rs` `BASE_*` constants (duplicate `client/build-identity.json` values; require synchronization), `RESERVED_BRAND_IDS` (`rete`, `base`, `default`), validation that white-label IDs differ from base, fixtures/tests (`white-label-acme.json`, `M4-entitlement-design.md`) | Derive or strictly synchronize `BASE_*` with `client/build-identity.json`; keep base document as base source and white-label as overlay; update exclusion/reservation rules and fixtures; add regression tests for base + representative white-label builds |

## 6. Ordering, dependencies, and gate evidence

### 6.1 Order

1. **Tracking (before work):** assign dedicated M2 work for each precondition,
   including the profile-ID asset naming rule (R3-M5; owner M2-09 #50) and the
   single-source checker (W4 promoted the existing
   `scripts/ci/check_identity_single_source.py` + tests to the canonical CI
   gate denominator on 2026-12-26; M2-05 owns remaining ownership gaps). The
   decision record (`M2-decision-record.md`) is accepted; implementation
   remains open until the tracked issues close.
2. **User-owned confirmations (deferred 2026-12-27):** trademark and store
   checks (section 3) were a gate condition; the user directed the gate with
   trademark/store deferred/waived and not yet considered. D1/D2/D3/D5/D6 and
   signing/store account ownership policies are accepted (`M2-decision-record.md`
   D1-D6, P4/P5), while trademark/store evidence and external credentials remain
   pending follow-ups. Record owner, date, selected value, and evidence in the
   task/issue record; repository checks cannot mark legal/store approval.
3. **Design/schema (decisions recorded; implementation depends on evidence):**
   finalize one base-identity schema and white-label overlay contract with
   generated-input rules covering section 5, migration rules for persisted
   state, and profile/brand update namespace. Normative PRD text is updated
   where the accepted decision changes it (for example audit paths, signing
   erratum, appendix E/20장) and implementation evidence remains separate.
4. **Implementation and migration (depends on schema):** wire all surfaces in
   section 4; extend the existing `scripts/ci/check_identity_single_source.py`
   (+ `scripts/ci/test_identity_single_source.py`) to close its remaining
   ownership gaps (and decide whether to promote
   `scripts/ci/check_rename_readiness.py` from preflight to gate); accepted
   D2/D3/D4/D5/D6 changes were applied by the 2026-12-27 full rename (CI
   evidence pending); wire signing/notarization and release assets; update
   tests, fixtures, and docs.
5. **Verification evidence (depends on implementation):** produce the evidence
   below on the final changed fingerprint; re-run after any change.
6. **Execute the rename gate once, before M2 packaging:** executed 2026-12-27
   by user order (`개명 rrgo`, `레거시 유지 필요없음 다바꿔`); then run M2
   packaging/gate checks. The rename gate is a precondition, not a substitute
   for the other M2 gate items; final CI/artifact evidence remains pending.

### 6.2 Dependency summary

| Precondition | Depends on | Blocks | Required evidence |
|---|---|---|---|
| Trademark/store confirmation | User/counsel/store accounts | Rename gate, M2 packaging | Deferred/waived by user direction 2026-12-27 (`개명 rrgo`; not yet considered); recorded confirmation/references still pending follow-up, user-owned, not verified here |
| D1 app/bundle/application IDs | Store/account/signing owner | Setting schema, signing, migrations, updater continuity | Accepted 2026-12-26, full Rete switch executed 2026-12-27; decision record + inspected artifacts for each platform remain M2-06/M2-07 evidence |
| D2 server DB / D3 audit path | D1/scope decision | Rebranding data migration evidence | Accepted 2026-12-26, Rete-only paths implemented; explicit migration/rollback tests preserving key/chain/permissions remain M2-07 evidence |
| D4 internal identifiers | Tech classification | OS/system/installer changes | Accepted 2026-12-26, full Rete switch executed 2026-12-27 for wire/persisted/OS/process-local/test identifiers; upgrade/uninstall tests remain |
| D5 signing settings/ownership | Certificate/store owner decision | Signing/notarization, Android update key continuity | Accepted 2026-12-26, `rete.*`/`RETE_*` only, material unchanged; P4/P5 ownership policies; signed/notarized artifacts + CI logs remain M2-10 evidence (no secrets in repo) |
| D6 update asset/profile naming | D1/D5, distribution policy | Update continuity | Accepted 2026-12-26, canonical Rete profile template + Rete-only assets/manifest executed 2026-12-27; signed release asset listing remains M2-09 evidence |
| Single-source build setting + checker | D1-D6 schema decisions; existing checker (W4 promoted to canonical 14-gate denominator 2026-12-26); M2-05 remaining gaps | Identifier single-source gate evidence | `scripts/ci/check_identity_single_source.py --check` PASS + `test_identity_single_source.py` PASS + artifact inspection across all surfaces; `BASE_*` derivation test |
| Rename readiness preflight (`scripts/ci/check_rename_readiness.py`) | Appendix E rows + repo tree | Not yet a CI gate; M2-05/M2-06 evidence | `--check` report with 0 scanner/row errors, resolved decision markers (0 unresolved after 2026-12-26; informational until promoted) |
| macOS notarization / iOS signing | Signing owner/credentials | M2 gate | External Apple credentials/team ID pending; notarized/stapled macOS build, signed iOS IPA, verification logs |
| M2 packaging | Rename gate + other M2 implementation | M2 gate | Rename gate executed 2026-12-27; PRD-3 16장 M2 gate evidence and CI still pending |

### 6.3 Gate evidence package (minimum)

- **Decision record:** every appendix E row either has a named user-confirmed
  value or an explicit recorded decision/deferral; the 2026-12-26 accepted
  decisions are in `docs/prd/M2-decision-record.md` (owner/date/impact/tracking),
  and the 2026-12-27 full execution + trademark/store deferral is in
  `docs/prd/M2-06-rename-gate-report.md`.
- **Trademark/store record:** user-owned confirmation checklist; **deferred by
  user direction on 2026-12-27** (user stated it is not yet being considered)
  and still unverified by code/legal review. Record the deferral in the report;
  complete the checklist as a follow-up without claiming clearance.
- **Single-source proof:** base build plus at least one representative
  white-label build from the base identity plus overlay; CI check reports 0
  unexpected identifiers; inspect generated Tauri config, `appInfo`
  (desktop/web), package manifests/Info.plist, APK/IPA/deb/NSIS metadata,
  server/web images and configs, updater manifests/assets.
- **Preflight scan:** `python3 scripts/ci/check_rename_readiness.py --check`
  output attached (appendix E rows parsed, resolved decision markers; 0
  unresolved after 2026-12-26). It is preflight/informational, not a CI gate.
- **Identity single-source gate:** `python3 scripts/ci/check_identity_single_source.py --check --root .`
  output (8 checks, 0 unexpected occurrences) and
  `python3 scripts/ci/test_identity_single_source.py` (24 tests); W4 promoted
  it to the canonical CI gate denominator (14 gates) on 2026-12-26, and M2-05
  tracks remaining ownership gaps and artifact evidence.
- **Migration proof:** explicit server DB path move and rollback; audit log
  chain/lock/grants preservation; desktop config/data/install path behavior;
  Android/iOS app data/App Group behavior; installer upgrade/uninstall;
  documented operator instructions. All paths/identifiers are Rete names.
- **Update proof:** installed clients discover/verify the Rete release;
  profile-qualified assets cannot overwrite another profile; signed manifests
  and keys verified for desktop, Android, and iOS release-page path;
  white-label brand key tests remain green.
- **Signing/packaging proof:** macOS Developer ID signed + notarized/stapled
  artifact; signed iOS IPA with expected App Group/extension; Android release
  signed with persistent key (not debug fallback); artifact names match the
  recorded decision.
- **M2 gate remainder:** PRD-3 16장 M2 requirements (artifact inspection 0
  findings, capability contract tests, and the other M2 items) verified
  separately on the final fingerprint.

## 7. Known factual gaps / follow-ups in source docs and code

- Appendix E decision rows were resolved on 2026-12-26 (D1-D6,
  `docs/prd/M2-decision-record.md`) and fully executed on 2026-12-27. The
  appendix records iOS identifiers `app.rete.ios`, `.broadcast`, `.tests` with
  App Group `group.app.rete.ios`, URL scheme `rete` and shared directory `Rete`.
- UI locales are `en.ts`, `ko.ts`, `zh.ts`; all use Rete product-name strings,
  and Chinese removal remains tracked separately (#39).
- Appendix E lists ALPN `rete/1`/`rete-direct/1`, persisted DPAPI entropy
  strings (`rete control code secret v1`, `rete saved device code v1`,
  `rete host identity v1`, `rete pairing code v1`,
  `rete console identity v1`), secure-channel/pairing labels, derived domains
  discovered by `scripts/ci/check_rename_readiness.py`
  (`rete-*-vN`/`rete-group`/`rete-fixture-*`, server space-separated domains,
  web session/cookie), App Group/URL scheme, service/pipe/helper/registry/device
  names, and update manifest filename/format; all are Rete names.
- `rete-truecolor`, `rete-begin`, and `rete-done` are test/e2e strings only;
  production terminal env sets `COLORTERM=truecolor` and
  `TERM_PROGRAM=Rete`.
- Audit storage uses `rete` paths only. Explicit path moves preserve hash
  chain, grants and permissions with conflict fail-closed. Rollback/ACL/CI
  verification remains M2-07 (section 2.3).
- R3-M5: profile-ID asset naming for M2 is owned by M2-09 (#50) in this
  inventory and was registered 2026-12-26 under Epic #40. R3-M6 dependency edges
  are recorded as 0 remaining; R3-M7 sequential merge constraint remains
  recorded in M0-issues 3장. R3-M8 (PolicyResultInput provenance / PRD-3
  frozen-table comparison) and R3-M9 (historical estimate re-estimation) remain
  unresolved under #37; exact status is in `M2-decision-record.md` §8.
- M4 white-label schema validation is tied to current base identifiers
  (`app.rete.client`, `app.rete.android`, `rete`, `Rete`,
  `rete-virtual-display`); `white_label.rs` `BASE_*` constants duplicate
  `client/build-identity.json` and must stay synchronized (or be derived).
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
- Rename data-migration helpers exist as APIs/CLIs/tests (`c984fd8` server
  SQLite, `a6a9532` audit/grants) for explicit path moves; D2/D3 default paths
  are implemented as of 2026-12-27. `docs/prd/M2-migration-design.md` records
  the Rete-only design; remaining integration and CI verification are M2-07.
- `docs/building.zh-CN.md` is stale after W3 (build identity section removed
  to preserve the #39/string-guard baseline); do not add Chinese lines.
- Android/Xcode consumer wiring tests: `scripts/mobile/white-label-config.test.mjs`
  tests the resolver only and is not CI-wired; Gradle/Xcode identity output is
  not asserted by CI tests.
- `python3 docs/prd/gen_inventory.py --check` requires the generated
  `client/src/lib/riv_web.wasm` on clean checkouts (`cd client && npm ci
  --no-audit --no-fund && node scripts/build-riv-web.mjs`; CI gates/python-tests
  run this prerequisite).
