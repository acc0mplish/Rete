# M2 full rename design (accepted 2026-12-26; full rename executed 2026-12-27)

- Status: **ACCEPTED decisions in `docs/prd/M2-decision-record.md` (D1-D6);
  full rename gate executed 2026-12-27.**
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
  are the only names read by current code.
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
