# M2 full rename design (accepted 2026-12-26; full rename executed 2026-12-27)

- Status: **ACCEPTED decisions in `docs/prd/M2-decision-record.md` (D1-D6);
  full rename gate executed 2026-12-27; M2-07 local migration verification
  recorded 2026-12-27 (platform/CI evidence pending).**
  On 2026-12-27 the user ordered `개명 rrgo`, then in the same day
  `레거시 유지 필요없음 다바꿔`. The second instruction supersedes the earlier
  legacy-retention choices (D1 legacy app IDs/containers, D4 frozen
  wire/persisted strings and persisted OS identifiers, D5 fallback aliases,
  D6 legacy update assets/manifests). All active identifiers are now Rete-only:
  `rete-*`/`Rete`. There are no legacy aliases, fallbacks, dual acceptance,
  frozen exceptions or allowlists. Trademark/store confirmation was
  deferred/waived by user direction, not confirmed. See
  `docs/prd/M2-06-rename-gate-report.md` for the row-by-row result.
- Normative and planning inputs:
  - `docs/prd/PRD-rest-categories.md` appendix E (full rename replacement
    table), appendix F (white-label build setting), chapter 18 (T29),
    chapter 20 (open decisions).
  - `docs/prd/PRD-1-module-foundation.md` section 0 item 1 (G1 rename gate)
    and section 6 (approval signing domains).
  - `docs/prd/PRD-3-policy-entitlement.md` section 11 (audit and fail-closed),
    section 16 (M2 gate), and the frozen format table (audit record/path rules).
  - `docs/prd/M2-preconditions.md` (sections 2.1-2.6, 4-7).
  - `docs/prd/M2-issues.md` (M2-03, M2-05, M2-06, M2-07, M2-08, M2-09,
    M2-10, M2-11 and sections 2/5) and `docs/prd/M2-issue-map.md` section 5.
  - `docs/prd/M4-entitlement-design.md` (white-label update trust contract).
- Code baseline: historical `5caab5e` (2026-12-26) plus later helper hardening;
  after the 2026-12-27 full rename every identifier listed below uses Rete
  names only. Code notes in this file state the post-rename design; final CI
  and platform artifact evidence remain M2-07/M2-11.

## 0. Scope and non-negotiable invariants

In scope:

1. Server SQLite database filename and environment override.
2. Audit log and approval-grant ledger paths.
3. Updater asset names, manifest filename and format.
4. Tauri, Android and iOS bundle/application IDs, App Group, URL scheme and
   stored app data paths.
5. Installer, service, registry, device and other OS-visible identifiers.
6. Wire, pairing, PAKE, session-key, safety-code and persisted DPAPI entropy
   identifiers.

Adjacent surfaces also covered by the 2026-12-27 full rename: `RETE_*`
environment variables, Gradle `rete.*` properties, signing/derived domains,
server/web image and container names (`rete-server`, `rete-web`), and
white-label release binding. No migration below keeps an old identifier or
alias.

Module-level manifest migrations (`settings_version`, `data_version`,
`migration`, PRD-1 section 7 and M2-03) are a separate mechanism from the
rename. A rename must not bump module data versions or rewrite module records
unless explicitly coordinated; any explicit path move must include
inactive-module data and retain M2-03 rollback, `temporarily_unavailable`,
audit, and downgrade semantics.

Cross-cutting invariants for explicit data moves:

- **No silent fresh state.** A failed move must not create a new empty
  database, audit chain, grant ledger or config and let the product continue
  as if nothing was lost. Fail closed or require an explicit operator choice.
- **Single writer.** Moves run only while source and target writers are
  stopped; SQLite writers, services and running tray/agent processes must not
  write during cutover.
- **Atomic visibility.** Publish a target only after it is fully written,
  fsynced and verified. Prefer same-filesystem atomic rename; never expose a
  partially written target under the final name.
- **Preserve bytes and semantics.** Audit frames, grant ledger frames, SQLite
  page/row contents, server key, fixed/retired codes, DPAPI ciphertext,
  permissions/ACLs and ownership must be preserved.
- **Idempotent and conflict-safe.** A retry after a crash must complete or fail
  without overwriting an existing target or merging two histories silently.
- **Rollback is part of the feature.** Keep source state recoverable until the
  target has been verified in real operation.

## 1. Canonical surfaces (Rete-only)

| Surface | Canonical Rete identifiers | Code locations | Status |
|---|---|---|---|
| Server DB | `rete.db` default next to certificate; `RETE_DB` is the only override; explicit operator move via `--migrate-db <SOURCE> <TARGET>` / `RETE_DB_MIGRATE_FROM` / `RETE_DB_MIGRATE_ALLOW_EMPTY`; conflict fails closed | `server/src/main.rs`, `server/src/codes.rs`, `server/src/db_migrate.rs`, `docker-compose.yml`, `docs/deploy.md`, `server/DB_MIGRATION.md` | Implemented 2026-12-27; final Docker/rollback/CI evidence M2-07/M2-11 pending |
| Audit/grants | `rete` directory under platform system/user data roots (`%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`, user-data `rete/audit.log`); `audit.log`, `grants.log`, `audit.lock`; explicit operator move via `rete-audit-migrate` | `crates/rete-audit/src/paths.rs`, `storage.rs`, `grant.rs`, `lock.rs`, `fail_closed.rs`, `migrate.rs`, `client/src-tauri/src/host/audit.rs` | Implemented 2026-12-27; Windows ACL/rollback/CI evidence M2-07/M2-11 pending |
| Updater | `Rete_{version}_{profile}_{target}` canonical (`full` uses `Rete_{version}_full_{target}`); `Rete-update.json`; format `rete-update-v1`; `RETE_UPDATE_REPO` / Gradle `rete.update*` | `client/build-identity.json`, `client/src-tauri/src/config/build_info.rs`, `client/src-tauri/src/update/*`, `.github/scripts/sign-update.mjs`, `.github/workflows/release.yml`, Android `core/Update*.kt`, iOS `Core/Updater.swift` | Templates/docs executed 2026-12-27; release artifact evidence M2-09/M2-11 pending |
| App IDs/data | `app.rete.client`, `app.rete.android`, `app.rete.ios`, `app.rete.ios.broadcast`, `app.rete.ios.tests`, `group.app.rete.ios`, URL scheme `rete`, `data_path` `rete`, iOS shared directory `Rete` | `client/build-identity.json`, `config.rs`, `android/app/build.gradle.kts`, `AndroidManifest.xml`, `Stores.kt`, `ios/project.yml`, `ios/Shared/SharedStore.swift`, `AppModel.swift` | Full switch executed 2026-12-27; platform artifact verification M2-07 pending |
| OS/install identifiers | Windows service/display/registry/VDD (`Rete`, `rete.exe`, `ROOT\RETEVIRTUALDISPLAY\0000`, `SOFTWARE\Rete\VirtualDisplay`, `%ProgramData%\Rete\VirtualDisplay`); macOS `app.rete.awdl`, `Rete Microphone`/`Rete Camera`/`Rete Screen`, `TERM_PROGRAM=Rete`; Linux `/usr/bin/rete`, `~/.config/rete`, FUSE `rete-clip`/FSName `rete`; single-instance `rete.single-instance.*` / `Local\Rete.*` / `Global\Rete.*`; `rete-virtual-display` | `client/src-tauri/src/winsvc/*`, `windows/hooks.nsh`, `linux/prerm`, `awdl/*`, `host/virtual_display/*`, `clipfiles/linux.rs`, `update/install.rs`, `single_instance.rs` | Full switch executed 2026-12-27; upgrade/uninstall/artifact evidence M2-06/M2-07 pending |
| Wire/persisted | ALPN `rete/1`, `rete-direct/1`; Noise `rete e2e 9`; pairing `rete pairing 9`; PAKE `rete controller`/`rete host`; session labels `rete control datagram`, `rete control`, `rete video`, `rete bulk`, `rete files`, `rete audio`; safety code `rete safety code`; DPAPI entropy `rete ... v1` | `crates/rete-proto/src/lib.rs`, `crates/rete-proto/src/handshake.rs`, `crates/rete-link/src/secure.rs`, `client/src-tauri/src/config.rs` | Full switch executed 2026-12-27; CI evidence pending |

## 2. Migration and rollback rules

- **Renamed identifiers only.** There is no legacy filename, path, environment
  variable, Gradle property, domain, asset or manifest alias. `RETE_DB`,
  `RETE_UPDATE_REPO`, Gradle `rete.*`, `Rete_*` assets and `Rete-update.json`
  are the only names read by current code. Pre-rename data reaches Rete paths
  only through the explicit operator move helpers or an operator backup/restore;
  no current code scans for or dual-accepts a pre-rename name.
- **Explicit operator moves remain possible.** `server/src/db_migrate.rs`
  (`--migrate-db <SOURCE> <TARGET>`, `RETE_DB_MIGRATE_FROM`) and
  `crates/rete-audit/src/migrate.rs` (`rete-audit-migrate`) preserve snapshots,
  integrity checks, atomic publication, `.migrated-backup` archives, and
  fail-closed conflict handling when an operator explicitly supplies source and
  target paths. These helpers do not reintroduce automatic legacy fallback.
- **Server DB (`rete.db`).** Preserve the server key, `fixed_codes`,
  `retired_codes`, `prev_hash`, `user_version` semantics and committed WAL
  content. When source and target differ, stage and verify before publication;
  if both exist without an explicit operator choice, fail closed and report.
  Docker `/data` volume guidance follows `rete.db` only.
- **Audit/grants (`rete`).** Preserve exact `audit.log` bytes and hash chain,
  `grants.log` records and per-file permissions/ACLs. `audit.lock` serializes
  writers and is not copied as data. A conflict between source and target
  fails closed. Risky modules remain fail-closed on audit unavailability.
- **Updater.** Assets are `Rete_{version}_{profile}_{target}`; `full` is
  `Rete_{version}_full_{target}`. `Rete-update.json` carries `rete-update-v1`
  only. Cross-profile asset overwrite is rejected and every asset is signed,
  checksummed and listed in the manifest.
- **App IDs/data.** The Rete bundle/application IDs, App Group, URL scheme and
  `data_path` are the only identifiers read by new builds. Platform artifact
  inspection verifies the new names on desktop, Android and iOS.
- **OS/system identifiers.** Installers, services, registries, helpers, device
  names, FUSE mounts and single-instance IPC all use Rete names; install,
  upgrade and uninstall tests run on the Rete names.

## 2.1 Appendix E data/compat row matrix (Rete-only verification)

Under the 2026-12-27 user instruction (`레거시 유지 필요없음 다바꿔`) there is no
automatic filename, path, environment-variable, domain, asset or container
alias. A pre-rename value reaches the current Rete name only through an
explicit operator path move or an operator backup/restore. The table records,
for every appendix E data/compat row, the migration or N/A rationale, the
explicit move mechanism, backup/rollback, tests/fixtures and current runtime
verification status.

| Appendix E row | Canonical Rete value | Migration or N/A rationale | Backup / rollback | Tests / fixtures | Runtime / evidence status |
|---|---|---|---|---|---|
| Server DB | `rete.db` next to the certificate; `RETE_DB` sole override; `PRAGMA user_version` 3 with server key, fixed/retired codes | Automatic legacy-filename lookup is N/A (no alias; startup opens only `rete.db`/`RETE_DB`). Explicit operator move: `rete-server --migrate-db <SOURCE> <TARGET>`, `RETE_DB_MIGRATE_FROM`, `RETE_DB_MIGRATE_ALLOW_EMPTY=1`; conflict fails closed | Source renamed to `<SOURCE>.migrated-backup` (+ sidecars) after atomic snapshot; rollback procedure removes target/sidecars and restores backup (tested); legacy move failure rolls back published target | `server/src/db_migrate.rs` unit tests; `server/tests/db_migrate_cli.rs` (WAL, conflict, rollback, env decoys, idempotency) | Local `cargo test -p rete-server --locked` passes (79 unit / 15 integration); Docker volume run pending M2-11 |
| Audit log / grants | `rete` directory: `%ProgramData%\rete\audit.log`, `/Library/Application Support/rete/audit.log`, `/var/lib/rete/audit.log`, user-data `<user_data>/rete/audit.log`; `grants.log`, `audit.lock` | Automatic legacy-path fallback is N/A (D3). Explicit operator move: `rete-audit-migrate --legacy <dir> --new <dir> [--mode copy\|move] [--on-conflict fail\|overwrite]`; default Copy keeps legacy intact; conflict fails closed | Copy mode keeps legacy as rollback copy; move mode removes legacy only after verified durable copy and restores both on failure; partial tail preserved verbatim for startup recovery | `crates/rete-audit/tests/migration.rs`, `paths_permissions.rs`, `fail_closed.rs`, `storage_io.rs`, `audit_corpus.rs`; `client/src-tauri/src/host/audit.rs` | Local `cargo test -p rete-audit --locked` passes; client audit tests 12 passed; Windows ACL installation / Docker runtime pending M2-11 |
| Desktop config / data path | Windows: `config.toml` next to `rete.exe`; macOS: `~/Library/Application Support/app.rete.client/config.toml`; Linux: `$XDG_CONFIG_HOME/rete/config.toml` (`~/.config/rete`); compiled `data_path` `rete` (white-label overlay replaces it) | Container/path alias is N/A (D1): new builds read only `app.rete.*` and `rete`; operator moving pre-rename data copies the old data directory into the Rete path while processes are stopped | Stop processes and copy/rename the old config/data files; keep a backup until verified; no silent fresh config (existing config is parsed, not overwritten; missing file is regenerated with state carried from the last read) | `client/src-tauri/src/config.rs` path rule tests for Windows/macOS/Linux and white-label `data_path`; `config::tests::file_lifecycle`; `build_info.rs` identity tests | Local client config tests 24 passed on macOS host (pure Windows/Linux path rules verified; real Windows/Linux runtime pending) |
| Desktop shared data (devices, address book, layout, window state) | `[[device]]` address book and `virtual_layout` in `config.toml`; `window-size.json`, `wallpaper`, `rete-privacy.png` beside config; Windows per-user files under Tauri `app_local_data_dir` (`%LOCALAPPDATA%\app.rete.client`) | No format change in the rename, so no data-version migration is needed; pre-rename file copy is explicit operator action | `config.toml` backup/restore; missing file regeneration carries state from memory; unknown future keys are ignored on read and preserved by ordinary edits (regeneration drops unknown keys; back up before downgrade) | `config::tests::module_disable_and_downgrade_keep_persisted_data`, `devices_in_the_file`, `regenerate_keeps_state`, `devices.rs` layout roundtrip tests | Local config tests pass; GUI/OS file location inspection pending artifact evidence |
| Mobile app data / App Group | Android `app.rete.android`; iOS `app.rete.ios`, `.broadcast`, `.tests`, App Group `group.app.rete.ios`, URL scheme `rete`, shared directory `Rete` | Container/App Group alias is N/A (D1): no legacy container read; reinstall/new app identity starts at Rete container; pre-rename data migration is explicit operator copy outside the app | Operator backup/restore of container/App Group data; iOS keychain/App Group data stays in the new container | `scripts/ci/check_identity_single_source.py` checks (base identity, iOS/Android derivation); `crates/rete-module/tests/build_identity.rs`, `crates/rete-entitlement/tests/build_identity_build.rs` | Identity contract tests pass; signed platform artifact/App Group inspection pending M2-11 |
| Environment variables | `RETE_*` only (server, web, desktop build/runtime, audit migration, build identity, white-label, update/signing); Gradle `rete.*` | No legacy fallback or dual acceptance (D5); unprefixed/legacy names are ignored; build-time `option_env!` keys require a rebuild | N/A (configuration values); operator recreates build/CI variables under `RETE_*`; secrets remain unchanged | `crates/rete-proto/src/env_compat.rs`, `client/src-tauri/src/config/env_compat.rs`, `server/tests/db_migrate_cli.rs` (`unprefixed_env_decoy_names_are_ignored`, `rete_max_file_size_is_read_and_invalid_value_fails_closed`), `.github/scripts/sign-update.test.mjs`, `scripts/mobile/white-label-config.test.mjs` | Server env tests and JS sign-update tests (12) pass; Android/iOS/CI build-env evidence pending M2-10/M2-11 |
| Signing / derived domains | `rete-approval-v1`, `rete-approval-poll-v1`, `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`, `rete-device-revocation-v1`, `rete-policy-v1`, `rete-entitlement-v1`, `rete-register-v1`, `rete-group`, `rete-update-v1`, `rete-fixture-*`; server `rete` space-separated domains; web `rete-web-session\0` / `rete_auth` | No dual acceptance of pre-rename domains (D4); wrong-domain signatures are rejected; new signatures use Rete domains only | N/A (derived bytes); existing signed fixtures/corpus regenerated with Rete domains; operator re-signs/rebinds where persisted | `crates/rete-approval/tests/wire_formats.rs` (distinctness, prefix, cross-domain rejection), `crates/rete-module/tests/identity_vectors.rs`, `identity_trust.rs`, `policy_bundle.rs`, `crates/rete-entitlement/tests/update_key_separation.rs`, server `broker::tokens` tests, `web/src/auth.rs` tests | Local workspace tests pass (approval 12, module identity/policy/token tests, entitlement 1); release/signing artifact evidence pending M2-10 |
| Wire / persisted identifiers | ALPN `rete/1`, `rete-direct/1`; Noise `rete e2e 9`; pairing `rete pairing 9`; PAKE/session labels; safety code; DPAPI entropy `rete ... v1` | No pre-rename persisted decryption compatibility (D4); old ciphertext is not decrypted by Rete entropy names; persisted state can be cleared/restored by operator | Operator backup/restore; DPAPI ciphertext backup is inert across naming change unless restored under matching build; document data reset as explicit choice | `crates/rete-proto/tests`, `crates/rete-link` secure/handshake tests, `client/src-tauri/src/config.rs` DPAPI entropy constants and secret roundtrip tests | Local tests pass; mixed-version/upgrade evidence pending M2-06/M2-11 |
| Internal / OS / service identifiers | Windows service `Rete`, `rete.exe`, `ROOT\RETEVIRTUALDISPLAY\0000`, `SOFTWARE\Rete\VirtualDisplay`, `%ProgramData%\rete\VirtualDisplay`, pipes `rete-host-*`/`rete-clip-*`, `Local\Rete.Quit`; macOS `app.rete.awdl`, device names `Rete Microphone/Camera/Screen`, `TERM_PROGRAM=Rete`; Linux `/usr/bin/rete`, `~/.config/rete`, FUSE `rete-clip`/`rete`; single-instance `rete.single-instance.*`/`app.rete.single-instance.*` | No legacy identifier alias (D4); existing OS-registered objects from pre-rename installs are not auto-adopted; clean install/upgrade uses Rete names; operator removes stale old objects only if needed (outside Rete names) | Installer/uninstaller owns created objects; profile replacement cleanup owned by installer/M2-08; no data deletion from module disable | `client/src-tauri/src/single_instance.rs`, `winsvc/mod.rs`, `awdl/helper.rs`, `clipfiles/linux.rs`, `host/virtual_display/device.rs` tests; `scripts/ci/check_identity_single_source.py` hardcoded scan | Local identity checker passes (8 checks, 0 unexpected); install/upgrade/uninstall tests pending M2-06/M2-11 |
| Update manifest / assets | `Rete_{version}_{profile}_{target}`, `Rete_{version}_full_{target}`, `Rete-update.json`, `rete-update-v1`, `RETE_UPDATE_REPO`, Gradle `rete.update*` | No legacy asset/manifest alias or dual acceptance (D6); only profile-qualified Rete assets | N/A (release artifacts); operator publishes new Rete assets/manifest; old installs continue on their own asset family if shipped | `client/src-tauri/src/config/build_info.rs` tests, `client/src-tauri/src/update/mod.rs` tests, `.github/scripts/sign-update.test.mjs`, `crates/rete-entitlement/tests/update_key_separation.rs` | Local JS sign-update tests (12) and config/update tests pass; release artifact listing pending M2-09/M2-11 |
| Build signing settings | Gradle `rete.keystore`, `rete.keyAlias`, `rete.keyPassword`, `rete.keystorePassword`, `rete.server`, `rete.serverFp`, `rete.updateRepo`, `rete.updatePublicKey`, `rete.abis`; `RETE_*` env/secrets | No legacy property fallback (D5); existing keystore/key/certificate material and ownership do not move | N/A (build settings); operator renames CI variables/secrets to `RETE_*`; keep keys/certificates in custody | `.github/scripts/sign-update.test.mjs`, `scripts/ci/check_identity_single_source.py`, `docs/building.md` | Local JS tests pass; signed/notarized artifacts pending M2-10 |
| Module `settings_version` / `data_version` / `migration` | All 61 seeds: `settings_version` 0, `data_version` 0, `migration` None, `data_retention` `KeepOnDisable` | Rename does not bump module versions; no module migration path is required at rename time. Future bumps require both version and migration path; inactive-module data is included; downgrade declaration required | Module migration runner (rollback previous data + `temporarily_unavailable` + audit) is M2-03; rename rollback uses operator backup/restore | `crates/rete-module` seed/manifest tests (existing); `client/src-tauri/src/config.rs::module_disable_and_downgrade_keep_persisted_data` | Declaration + config-layer preservation verified locally; M2-03 runner/downgrade runtime pending M2-03 |

## 2.2 Desktop settings/data paths by OS

| OS | `config.toml` | Per-user files beside config (`window-size.json`, `wallpaper`, `rete-privacy.png`) | Audit storage | GUI installer/OS identifiers | Verified by |
|---|---|---|---|---|---|
| Windows | `<install dir>/config.toml` next to `rete.exe` (install directory; shared by service and accounts for all-users install) | Tauri `app_local_data_dir()` = `%LOCALAPPDATA%\app.rete.client` (white-label uses its bundle ID) | System: `%ProgramData%\rete\audit.log`; user: `%APPDATA%\rete\audit.log`; virtual display `%ProgramData%\rete\VirtualDisplay` | Service `Rete`, `Local\Rete.Quit`, `ROOT\RETEVIRTUALDISPLAY\0000`, `SOFTWARE\Rete\VirtualDisplay`, pipes `rete-host-*`/`rete-clip-*` | Pure path rule test in `config.rs`; audit path resolution/permission tests; OS identifier tests; real Windows ACL/runtime pending |
| macOS | `~/Library/Application Support/app.rete.client/config.toml` | `~/Library/Application Support/app.rete.client/` (`app.rete.client` bundle ID; white-label bundle ID) | System: `/Library/Application Support/rete/audit.log`; user: `~/Library/Application Support/rete/audit.log` | Helper `/Library/PrivilegedHelperTools/app.rete.awdl`, launchd `app.rete.awdl`, `Rete Microphone/Camera/Screen`, `TERM_PROGRAM=Rete` | Pure path rule test (macOS); audit path tests (local macOS host); awdl helper tests; signed/notarized artifact pending M2-10 |
| Linux | `$XDG_CONFIG_HOME/rete/config.toml` or `~/.config/rete/config.toml` (white-label `data_path`) | `$XDG_CONFIG_HOME/rete/` or `~/.config/rete/` | System: `/var/lib/rete/audit.log`; user: `$XDG_DATA_HOME/rete/audit.log` or `~/.local/share/rete/audit.log` | `/usr/bin/rete`, FUSE mount `rete-clip`, FSName `rete`, config `~/.config/rete` | Pure path rule test (Linux); audit path tests; Linux clipfiles unit tests; runtime/package tests pending M2-11 |

The client `resolve_config_path` helper is pure and is tested for all three
platforms in `config::tests::config_path_rules_cover_platform_and_white_label_paths`;
`path()` keeps the same runtime behavior (`cfg(test)` still uses `TEST_PATH`).
No pre-rename app container, bundle ID or data path is read.

## 2.3 Disabled modules and downgrade declaration

- **No rename-time version bump.** All 61 seed manifests remain
  `settings_version: 0`, `data_version: 0`, `migration: None` with
  `data_retention: KeepOnDisable` (`crates/rete-module/src/manifest/seeds.rs`,
  generated registry). The rename does not invoke a module data migration and
  does not rewrite module records.
- **Disabling a module does not delete data.** Module toggles are settings
  fields in `config.toml`; persisted data (control code, devices/address book
  with `virtual_layout`, paired controllers, host/controller identities, relay
  trust) is retained. Verified locally by
  `client/src-tauri/src/config.rs::tests::module_disable_and_downgrade_keep_persisted_data`.
  Deletion requires the `data_retention` policy and an explicit user action
  (PRD-1 7장); the M2-03 runtime consumer for `data_retention` is pending.
- **Inactive module data is in scope.** An explicit operator path move/restore
  moves the whole data root/config (including disabled modules' records); the
  rename does not filter by enabled state.
- **Downgrade declaration (rename).** Pre-rename builds use different app
  IDs/paths and are not compatibility targets: they do not read Rete paths,
  and Rete builds do not read pre-rename paths. Downgrade procedure for an
  operator:
  1. Stop all Rete processes/services.
  2. Server DB: remove `<TARGET>` and `-wal`/`-shm`, move
     `<SOURCE>.migrated-backup` (+ sidecars) back to `<SOURCE>`, then start the
     older server with `RETE_DB` pointing at `<SOURCE>` (schema `user_version`
     is preserved by the helper; no migration gate schema change).
  3. Audit: `Copy` mode leaves the legacy directory intact; for `Move`/overwrite
     restore the operator's copy. Any failure during move restores legacy and
     destination automatically (tested).
  4. Desktop: restore the backed-up `config.toml` and per-user files into the
     older build's platform data path. The current parser ignores unknown future
     keys on read and ordinary edits preserve them; regeneration drops unknown
     keys, so back up before downgrading. No module version was bumped, so no
     module downgrade handler runs.
- **`temporarily_unavailable` / audit applicability.** For the rename, audit
  storage unavailability fails closed as `audit_unavailable` for risky modules
  (and is non-blocking for non-risky modules), verified by
  `crates/rete-audit/tests/fail_closed.rs::migration_conflict_fails_closed_for_risky_modules_only`
  and `client/src-tauri/src/host/audit.rs::tests::default_host_migration_failure_fails_closed_for_risky_modules`.
  The PRD-1 rule "migration failure rolls back previous data, marks the module
  `temporarily_unavailable`, and records audit" applies to the module
  settings/data migration runner owned by M2-03; it is not exercised by the
  rename (no module version bump) and remains a pending dependency. Server DB
  and audit migration tools report failure to the operator/exit code and do not
  emit a module-level `temporarily_unavailable` event.

## 2.4 Environment variables and signing-domain behavior

- **Only `RETE_*` is read.** There is no legacy fallback or dual acceptance.
  Representative keys verified: server `RETE_DB`, `RETE_CERT`, `RETE_KEY`,
  `RETE_LISTEN`, `RETE_CERT_NAMES`, `RETE_MAX_FILE_SIZE`, `RETE_MAX_SESSIONS`,
  `RETE_MAX_CONNS_PER_IP`, `RETE_NEW_CODES_PER_IP`,
  `RETE_CONNECTS_PER_MINUTE`, `RETE_DB_MIGRATE_FROM`,
  `RETE_DB_MIGRATE_ALLOW_EMPTY`; desktop build/runtime `RETE_SERVER`,
  `RETE_SERVER_FP`, `RETE_UPDATE_REPO`, `RETE_HW_ENCODER`, `RETE_PROFILE`,
  `RETE_REQUIRE_HW_TEST`, `RETE_WHITE_LABEL_*`, `RETE_BUILD_IDENTITY`;
  update/signing `RETE_UPDATE_PUBLIC_KEY`, `RETE_UPDATE_PRIVATE_KEY`,
  `RETE_UPDATE_PROFILE`, `RETE_ANDROID_*`; web `RETE_SERVER`,
  `RETE_SERVER_FP`, `RETE_SERVER_TRUST`, `RETE_WEB_CERT`, `RETE_WEB_KEY`,
  `RETE_WEB_CERT_NAMES`, `RETE_WEB_IDENTITY`, `RETE_WEB_LISTEN`,
  `RETE_WEB_ROOT`, `RETE_WEB_PASSWORD`, `RETE_NAME`, `RETE_WHITE_LABEL_PLAN`.
  Server tests prove unprefixed decoys are ignored and RETE keys are honored
  (`server/tests/db_migrate_cli.rs::unprefixed_env_decoy_names_are_ignored`,
  `rete_max_file_size_is_read_and_invalid_value_fails_closed`);
  `env_compat` tests cover prefix validation, blank handling and numeric
  parsing; `sign-update.test.mjs` covers `RETE_UPDATE_REPO`/release env;
  white-label resolver tests cover `RETE_WHITE_LABEL_*`/`RETE_BUILD_IDENTITY`.
  Build-time `option_env!`/value-injection keys take effect only after rebuild
  (documented, no runtime fallback).
- **Signing/derived domains use Rete names only.** `crates/rete-approval/tests/wire_formats.rs`
  asserts exact strings for `rete-approval-v1`, `rete-approval-poll-v1`,
  `rete-approval-register-v1`, `rete-admin-cert-v1`, `rete-revocation-v1`,
  domain distinctness, prefix framing and cross-domain rejection;
  `crates/rete-module/tests/identity_vectors.rs` / `identity_trust.rs` cover
  `rete-register-v1`, `rete-group`, `rete-device-revocation-v1`,
  `rete-revocation-v1`; `policy_bundle.rs` covers `rete-policy-v1`;
  `crates/rete-entitlement/tests/update_key_separation.rs` covers
  `rete-update-v1`; M4 product-token domain `rete-entitlement-v1` is pinned in
  `crates/rete-module/src/entitlement/token.rs` (and its tests);
  server `broker::tokens::tests` cover `rete resume proof v1`,
  `rete resume token v2`, `rete code secret v1` and `codes.rs` uses
  `rete code binding v1`; `web/src/auth.rs` tests cover `rete-web-session\0`
  and cookie `rete_auth`. There is no old-domain dual acceptance; wrong-domain
  signatures fail.

## 2.5 Profile and OS identifiers

- Base identity source `client/build-identity.json`: `product_name` `Rete`,
  `bundle_id` `app.rete.client`, `application_id` `app.rete.android`,
  `data_path` `rete`, `service_identifier` `Rete`,
  `virtual_device_identifier` `rete-virtual-display`, update asset template
  `Rete_{version}_{profile}_{target}`. Profile wiring (`full`, `controller`,
  `agent`, test builds) compiles the matching profile feature and asset name.
- OS-visible identifiers are Rete-only: Windows service `Rete`, `rete.exe`,
  `Local\Rete.Quit`, pipes `rete-host-*`/`rete-clip-*`,
  `ROOT\RETEVIRTUALDISPLAY\0000`, `SOFTWARE\Rete\VirtualDisplay`,
  `%ProgramData%\rete\VirtualDisplay`; macOS `app.rete.awdl`,
  `Rete Microphone`/`Rete Camera`/`Rete Screen`, `TERM_PROGRAM=Rete`;
  Linux `/usr/bin/rete`, `~/.config/rete`, `rete-clip`/FSName `rete`;
  single-instance `rete.single-instance.*`/`app.rete.single-instance.*`.
- Verified locally by `scripts/ci/check_identity_single_source.py --check --root .`
  (8 checks, 0 failed, 0 unexpected hardcoded occurrences) plus client unit
  tests (`single_instance`, `awdl::helper`, `clipfiles::linux`, `winsvc`,
  `host::virtual_display::device`, `config::build_info`). Platform
  install/upgrade/uninstall and artifact inspection remain M2-06/M2-08/M2-11
  evidence.

## 2.6 Local verification results and pending evidence

Local command results for this design are recorded in
`docs/prd/M2-07-data-migration-report.md` section 4 (server DB, audit,
client path/config, env/domain/identity checks, PRD checks, string guard).
Pending external evidence is tracked there in section 6: Windows ACLs and
runtime paths, Docker volume procedure, platform artifact inspection
(desktop/Android/iOS), module migration runner/downgrade enforcement (M2-03),
profile stale asset/service removal (M2-03/M2-08), release/signing artifacts
(M2-09/M2-10), and the final repository CI run (M2-11).

## 3. Verification expectations

- `python3 docs/prd/check_prd_consistency_v5.py docs/prd`,
  `python3 docs/prd/check_appendices.py docs/prd`,
  `python3 -m unittest discover -s docs/prd/tests -v`, and
  `python3 docs/prd/gen_inventory.py --check` remain green on the final
  fingerprint.
- M2-07 verifies migration/rollback behavior for explicit path moves, server
  key/chain/grant preservation, Windows ACLs and Docker paths.
- M2-09/M2-11 verify release asset names, manifest/signature contents,
  platform artifact identifiers and CI gates for the full Rete rename.
- `docs/prd/M2-06-rename-gate-report.md` records the row-by-row rename result
  and final evidence references.
