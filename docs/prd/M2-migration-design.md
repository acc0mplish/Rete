# M2 rename data migration design (accepted decisions, 2026-12-26)

- Status: **ACCEPTED decisions (2026-12-26) in
  `docs/prd/M2-decision-record.md` (D1-D6); rename gate executed (2026-12-27).**
  D-MIG-1..D-MIG-6 below map to the accepted options A/A/A/C/A/A. The
  normative PRDs and appendix E were updated where the decision changes them
  (PRD-3 audit paths, PRD-1 signing erratum, PRD-rest appendix E/20장).
  On 2026-12-27 the user ordered `개명 rrgo`; active identifiers use `rete-*`/
  `Rete` and the accepted migrations are implemented where recorded below
  (D2/D3 implemented; D4 process-local/test-only renamed, persisted OS
  identifiers retained legacy; D5 aliases; D6 Rete assets + legacy aliases;
  D1 legacy retained). Trademark/store confirmation was deferred/waived by user
  direction, not confirmed. Rename-gate CI evidence is pending; see
  `docs/prd/M2-06-rename-gate-report.md`. Baseline code notes below preserve
  the historical 2026-12-26 baseline and do not by themselves close M2 issues.
- Baseline: historical code baseline `5caab5e` (2026-12-26; includes `c984fd8`,
  `a6a9532`, `3cb7d95`, `b815a9f`, `acbe5f0`), plus later main helper
  hardening (`49bf3f1`, `c5e6893`, `f83c30c`). At that historical baseline all
  repository identifiers were pre-gate `airhand` values and server DB/audit
  migration helpers were opt-in. After the 2026-12-27 rename gate the active
  identifiers are `rete-*`/`Rete` with the D1/D4 legacy exceptions and alias
  rules below; the pre-gate descriptions in this file are retained as
  historical baseline context except where marked post-gate.
- Normative and planning inputs:
  - `docs/prd/PRD-rest-categories.md` appendix E (rename replacement table),
    appendix F (white-label build setting), chapter 18 (T29), chapter 20 (open
    decisions).
  - `docs/prd/PRD-1-module-foundation.md` section 0 item 1 (G1 rename gate,
    wire-string freeze, one-major environment/domain compatibility) and
    section 6 (approval signing domains).
  - `docs/prd/PRD-3-policy-entitlement.md` section 11 (audit and fail-closed),
    section 16 (M2 gate), and the frozen format table (audit record/path rules).
  - `docs/prd/M2-preconditions.md` (especially sections 2.1-2.6, 4-7).
  - `docs/prd/M2-issues.md` (M2-03, M2-05, M2-06, M2-07, M2-08, M2-09,
    M2-10, M2-11 and sections 2/5) and `docs/prd/M2-issue-map.md` section 5.
  - `docs/prd/M4-entitlement-design.md` (white-label update trust contract).
- Baseline drift note: the earlier `M2-preconditions.md` snapshot at `eceb5ee`
  has been reconciled to the `5caab5e` code baseline (`6280276`). The current
  tree includes the moved client shell paths (`config/` and `host/` from
  `acbe5f0`), profile-qualified base update names (`b815a9f`), and opt-in DB
  and audit migration helpers (`c984fd8`, `a6a9532`). The identity
  single-source checker (`scripts/ci/check_identity_single_source.py` and its
  tests) is still preflight/informational and is not in `scripts/ci/gates.py`
  or the CI gate denominator. The checked-in `client/src-tauri/tauri.conf.json`
  still contains static `productName`/`identifier` fallbacks, while
  `client/src-tauri/build.rs` overrides them from `client/build-identity.json`
  at build time. That paragraph describes the historical pre-gate tree; since
  the 2026-12-27 rename gate the active names/status are recorded in the status
  bullets above and in `M2-06-rename-gate-report.md`.
- Preflight at baseline (informational, not a gate):
  `python3 scripts/ci/check_rename_readiness.py --check` reported 10/10
  rename-target categories still present, 7,434 rename-target occurrences,
  175 frozen-wire occurrences, and 5/5 appendix E decisions unresolved at the
  earlier baseline snapshot. After the 2026-12-26 decision record, appendix E
  markers resolve to 0 unresolved decisions; after the 2026-12-27 gate,
  remaining `airhand` occurrences are legacy/frozen/historical allowlist items
  recorded in `M2-06-rename-gate-report.md`.

## 0. Scope and non-negotiable invariants

In scope (requested migration surfaces):

1. Server SQLite database filename.
2. Audit log and approval-grant ledger paths.
3. Updater asset names, manifest names, and profile qualification.
4. Tauri, Android and iOS bundle/application IDs and stored app data, App Group
   and URL scheme.
5. Installer, service, registry and other OS-visible identifiers.

Adjacent surfaces that were coordinated outside this migration design and
executed by the 2026-12-27 rename gate (where noted in M2-06): general
`RETE_*`/legacy `AIRHAND_*` environment variable aliasing and signing/derived-
domain dual acceptance (appendix E; M2-06), build-signing Gradle property names
(M2-05/M2-06/M2-10), server/web image and container names, white-label release
jobs (M4), and code-signing/notarization credentials (M2-10). Wire-frozen strings
(ALPN `airhand/1`, `airhand-direct/1`, Noise/pairing/PAKE/session labels,
persisted DPAPI entropy) must not be changed by any migration below.

Module-level manifest migrations (`settings_version`, `data_version`,
`migration`, PRD-1 section 7 and M2-03) are a separate mechanism from the
rename/data-container migrations here. A rename migration must not bump module
data versions or rewrite module records unless explicitly coordinated; any
container move must include inactive-module data and retain the M2-03 rollback,
`temporarily_unavailable`, audit, and downgrade semantics. M2-07 evidence must
distinguish rename-only migration from module schema/version migration.

Cross-cutting invariants:

- **No silent fresh state.** If legacy state may exist, a migration failure must
  not create a new empty database, audit chain, grant ledger or config and let
  the product continue as if nothing was lost. Fail closed or require an
  explicit operator choice.
- **Single writer.** Migrations run only while old and new writers are stopped.
  `audit.lock`, SQLite writers, old services and running tray/agent processes
  must not write during cutover.
- **Atomic visibility.** Publish a target only after it has been fully written,
  fsynced and verified. Prefer same-filesystem atomic rename; never expose a
  partially written target under the final name.
- **Preserve bytes and semantics.** Audit frames, grant ledger frames, SQLite
  page/row contents, server key, fixed/retired codes, DPAPI ciphertext,
  permissions/ACLs and ownership must be preserved. Do not decrypt, re-encode
  or rewrite application data merely to change a path.
- **Idempotent and conflict-safe.** A retry after a crash must complete or fail
  without overwriting an existing target or merging two histories silently.
- **Rollback is part of the feature.** Keep the legacy state recoverable until
  the new path has been verified in real operation. A rollback procedure that
  loses post-cutover writes must say so explicitly.
- **Evidence on the final fingerprint.** Migration tests and platform artifact
  checks are gate evidence for M2-07/M2-11; they must be rerun after any change.
  This accepted design itself claims no migration test execution.

## 1. Quick baseline index

| Surface | Pre-gate baseline (2026-12-26) | Primary code locations (post-gate) | Governing PRD/issue | Accepted decision and 2026-12-27 execution status |
|---|---|---|---|---|
| Server DB | `airhand.db` next to certificate; `AIRHAND_DB` override; schema `user_version` 3; opt-in `--migrate-db` / `AIRHAND_DB_MIGRATE_FROM` helper leaves defaults unchanged | `server/src/main.rs`, `server/src/codes.rs`, `server/src/db_migrate.rs`, `docker-compose.yml`, `docs/deploy.md` | PRD-rest appendix E; M2-preconditions 2.2; M2-07 | ACCEPTED 2026-12-26 (D-MIG-1 / D2, option A): default `rete.db`, one-time startup migration from `airhand.db`, `RETE_DB` primary + `AIRHAND_DB` one-major fallback, conflict fails closed; implemented 2026-12-27, final CI/platform evidence M2-07/M2-11 pending |
| Audit/grants | `airhand` directory under platform system/user data roots; `audit.log`, `grants.log`, `audit.lock`; opt-in `rete-audit-migrate` helper leaves defaults unchanged | `crates/rete-audit/src/paths.rs`, `storage.rs`, `grant.rs`, `lock.rs`, `fail_closed.rs`, `migrate.rs`, `client/src-tauri/src/host/audit.rs` | PRD-3 11 and format table; M2-preconditions 2.3; M2-07 | ACCEPTED 2026-12-26 (D-MIG-2 / D3, option A): default `rete` directories, one-time migration preserving hash chain/grants/permissions, conflict fails closed; implemented 2026-12-27, final CI/platform evidence M2-07/M2-11 pending |
| Updater | `Airhand_{version}_{profile}_{target}` assets (`b815a9f`); legacy `Airhand_{version}_{target}` aliases for `full`; `Airhand-update.json`; `airhand-update-v1`; base profile wired (`full`/`controller`/`agent`); white-label has brand/profile | `client/build-identity.json`, `client/src-tauri/src/config/build_info.rs`, `client/src-tauri/src/update/*`, `.github/scripts/sign-update.mjs`, `.github/workflows/release.yml`, Android `core/Update*.kt`, iOS `Core/Updater.swift` | PRD-1 G2; appendix E/F; M2-09; M4 design | ACCEPTED 2026-12-26 (D-MIG-3 / D6, option A): profile-qualified canonical template + `full` legacy alias for one major; after rename gate publish Rete profile-qualified assets plus legacy-compatible assets for one major; baseline compatibility kept; Rete canonical assets + legacy aliases executed 2026-12-27, release/removal-gate evidence M2-09 pending |
| App IDs/data | `app.airhand.client`, `app.airhand.android`, `app.airhand.ios*`, `group.app.airhand.ios`, URL scheme `airhand`, `data_path` `airhand` | `client/build-identity.json`, `config.rs`, `android/app/build.gradle.kts`, `AndroidManifest.xml`, `Stores.kt`, `ios/project.yml`, `ios/Shared/SharedStore.swift`, `AppModel.swift` | Appendix E app IDs row; M2-preconditions 2.1; M2-06/M2-07 | ACCEPTED 2026-12-26 (D-MIG-4 / D1, option A): keep `app.airhand.*`, App Group `group.app.airhand.ios`, URL scheme `airhand` and existing containers/data_path through M2; no package-identity migration; legacy IDs/containers retained after 2026-12-27 gate, container-read verification M2-07 pending |
| OS/install identifiers | `Airhand` service/install/registry names; `airhand.exe`/`/usr/bin/airhand`; `app.airhand.awdl`; `ROOT\AIRHANDVIRTUALDISPLAY\0000`; FUSE `airhand` | `client/src-tauri/src/winsvc/*`, `windows/hooks.nsh`, `linux/prerm`, `awdl/*`, `host/virtual_display/*`, `clipfiles/linux.rs`, `update/install.rs`, `single_instance.rs` | Appendix E internal identifier row; M2-preconditions 2.4; M2-06/M2-07 | ACCEPTED 2026-12-26 (D-MIG-5 / D4, option C conservative): freeze wire/persisted compatibility strings, rename process-local/test-only names, keep persisted OS identifiers (Windows service/registry/VDD, macOS helper/device names, FUSE/install paths, single-instance/DPAPI) legacy during M2; process-local/test-only renames executed 2026-12-27, persisted legacy retained, allowlist/evidence M2-06/M2-07 |

## 2. Server SQLite database filename

### 2.1 Baseline state (pre-gate)

- `server/src/main.rs` chooses `AIRHAND_DB` when non-empty; otherwise
  `airhand.db` in the directory of the resolved certificate path
  (`AIRHAND_CERT`; default `data/` next to the executable, `/data` in the
  container through `AIRHAND_CERT=/data/cert.pem`).
- `server/src/codes.rs` has `SCHEMA_VERSION = 3` and `open()` creates the parent
  directory and opens/creates the SQLite file before checking `user_version`.
  Schema migrations create `fixed_codes` (v1), add `prev_hash` and `meta` (v2,
  holding the server key), and create `retired_codes` (v3). Journal mode is WAL
  with `synchronous = NORMAL`; `busy_timeout` is 5 seconds. A schema newer than
  the binary is rejected. `Bindings::open` loads the in-memory tables and server
  key and refuses startup on any initialization error; `None` is the explicit
  in-memory mode.
- `docs/deploy.md` tells operators to back up `data/` including `-wal`/`-shm`,
  and warns that older servers refuse a database upgraded by a newer server.
  `docker-compose.yml` mounts `./data:/data` and documents `airhand.db` and
  `AIRHAND_DB`.
- Existing tests in `server/src/codes.rs` cover restart preservation of the
  server key, fixed/retired rows, newer-schema rejection and corrupt-file
  startup failure. `server/src/broker/tests.rs` also opens a database named
  `airhand.db`.
- Opt-in migration helper baseline (`c984fd8`): `server/src/db_migrate.rs`
  exposes CLI mode `rete-server --migrate-db <LEGACY> <TARGET>` and startup
  hook `AIRHAND_DB_MIGRATE_FROM`. It snapshots through SQLite's online backup
  API (including committed WAL content), verifies integrity/schema/
  `user_version`, publishes atomically, and moves the legacy database and
  sidecars to `<legacy>.migrated-backup`; both paths present fails closed.
  The startup hook fails closed when the configured legacy and target are both
  absent unless `AIRHAND_DB_MIGRATE_ALLOW_EMPTY=1` is set. Default filename
  and environment resolution are unchanged. Tests:
  `server/tests/db_migrate_cli.rs` and unit tests in `db_migrate.rs`; docs:
  `server/DB_MIGRATION.md`.
- The database is the authority for fixed control codes, retired codes, the
  previous-key hash and the server signing key. Losing or recreating it can
  reassign codes and invalidate issued credentials.

### 2.2 Options

- **A. Rename the default to `rete.db` and migrate once at startup.** If the
  new default is absent and legacy `airhand.db` exists, snapshot the legacy
  database into a verified new file, archive the legacy set, then start. If
  both exist, fail closed. `RETE_DB` is the new override; `AIRHAND_DB` remains
  a one-major legacy override with the new name taking precedence.
- **B. Keep `airhand.db` through M2.** Rename variables/docs only. No DB
  migration evidence is needed, but the product's primary server data file
  keeps the legacy name.
- **C. Keep both paths writable indefinitely.** Reject: two writers can diverge
  into split-brain fixed-code ownership, especially across rollback or
  container upgrades.

### 2.3 Accepted decision (2026-12-26; D2 implemented 2026-12-27, final evidence pending)

**ACCEPTED (D-MIG-1 / D2, option A)**, with these explicit limits:

- Default filename becomes `rete.db` next to the resolved certificate.
- Resolution order: non-empty `RETE_DB`, then non-empty `AIRHAND_DB`, then the
  default next to the certificate. Explicit overrides are exact paths; automatic
  sibling migration applies only when neither override is set. An operator who
  explicitly points `AIRHAND_DB` or `RETE_DB` at a path owns that path.
- Automatic migration is one-time and fail-closed on ambiguity:
  - new file exists, legacy absent: open new normally;
  - neither exists: create new database normally (fresh server);
  - new absent, legacy exists: migrate once;
  - both exist: do not choose, do not merge; exit with an error naming both
    paths and the remediation.
- Preserve the server key, `fixed_codes`, `retired_codes`, `prev_hash`,
  `user_version` semantics and all committed WAL content. Do not regenerate the
  server key if a valid key exists in legacy `meta`.
- A durable migration marker is required so a crash after publishing the target
  but before archiving legacy state is not later misdiagnosed as an operator
  conflict. The marker records source identity/checksum, target identity, phase
  and the archive location; it is not a second database.
- Baseline helper note: the opt-in `db_migrate.rs` helper implements explicit
  path snapshot, verification, atomic publication, `.migrated-backup` archive,
  fail-closed conflict/startup policy (`RETE_DB_MIGRATE_ALLOW_EMPTY` with
  legacy `AIRHAND_DB_MIGRATE_ALLOW_EMPTY` fallback for intentional fresh
  installs) and idempotent reruns. As of 2026-12-27 automatic default-path
  migration, `RETE_DB`, marker/archive layout and deployment policy are
  implemented; final Docker/rollback evidence remains M2-07/M2-11.

### 2.4 Migration steps

1. **Quiesce.** Stop the old server (or `docker compose stop`). Do not start two
   server processes against the same data directory. Take a filesystem-level
   backup of the whole data directory (including `cert.pem`/`key.pem`, so the
   client-pinned certificate is retained).
2. **Resolve paths.** Determine the exact source and target. If an explicit
   override is set, bypass automatic migration and validate the exact path. For
   the default path, create the data directory only if needed; take an exclusive
   migration guard file in the target directory (for example
   `rete.db.migration.lock`) so two new servers cannot migrate concurrently.
3. **Inspect source set.** Require `airhand.db` (if present) plus any
   `airhand.db-wal` / `airhand.db-shm` to be treated as one set. If both
   `rete.db` and `airhand.db` exist, fail closed before modifying either. Check
   that the source is a readable SQLite database, is not newer than the current
   schema, passes `PRAGMA integrity_check`, and has the expected tables. A
   corrupt or newer source must not fall back to a fresh empty database.
4. **Snapshot, not naive copy.** Open the legacy database through SQLite so it
   can recover committed WAL frames, then use a consistent SQLite snapshot
   (the SQLite backup API with its required rusqlite feature enabled, or
   `VACUUM INTO` if the current dependency feature set is kept) into a staging
   target in the same directory. Do not copy `airhand.db` alone while WAL data
   exists, and do not copy `-shm` as durable state. Never hand-edit WAL files.
5. **Verify staging.** Close the backup cleanly, checkpoint/truncate staging WAL
   as appropriate, fsync the staging file and its directory, then open/verify
   the staging database:
   - `PRAGMA integrity_check` is `ok`;
   - schema version is the expected current version after normal migrations;
   - fixed-code and retired-code row sets match the source snapshot
     (code/hash/last-seen/prev-hash/retired-at counts and content digest);
   - if legacy had `meta.server_key`, the 32-byte value is byte-identical;
     only a legacy database that legitimately had no key may generate one;
   - no code is simultaneously fixed and retired.
6. **Publish atomically.** Write the migration marker with the verified source
   and target digests, re-check that `rete.db` is still absent, then rename the
   staging database to `rete.db`. Fsync the parent directory. If the platform
   cannot atomically rename without replacing an existing file, fail closed on
   the race; never overwrite.
7. **Archive legacy as a set.** Move `airhand.db`, any remaining
   `airhand.db-wal`, and `airhand.db-shm` into a timestamped backup directory or
   suffix (for example `migration-backup/airhand-<UTC>/`) in the same data
   directory; record checksums and the marker phase. Moving the legacy file
   away prevents an old binary from silently reopening it. Keep the archive
   until post-upgrade verification is complete.
8. **Start and verify.** Start the retained server on `rete.db`, observe the
   startup log (fixed/retired counts and database path), confirm previously
   known fixed codes still reclaim and retired codes stay unusable, then mark
   the migration complete. Retain at least one pre-migration backup according
   to operator policy.

### 2.5 Failure modes

| Failure | Required behavior |
|---|---|
| Both `airhand.db` and `rete.db` exist | Fail closed before any write; print both paths and remediation. Do not choose by mtime or size. |
| Source corrupt, truncated, wrong file or schema newer than binary | Exit non-zero; leave source untouched; no new target. |
| Source WAL cannot be recovered/read | Exit non-zero; preserve the full source set for operator recovery; no fresh DB. |
| Disk full, permission denied, read-only data directory, fsync/rename failure | Remove/leave staging only; source stays intact; no visible target; retry after fixing. |
| Crash after publish before archive | Marker + verification identifies the completed target; next start completes the archive rather than reporting a false conflict. |
| Crash before publish | Source intact; staged target is discarded or safely retried; never treat staging as final. |
| Stale migration lock or second server starts | Detect stale guard safely (PID/age/OS lock); a live holder causes fail-closed startup, not concurrent migration. |
| Old server still running | Unsupported; require stop. If detected by lock/verification failure, fail closed; document operational stop requirement. |
| Target exists before publish (race or operator created it) | Do not overwrite; fail closed and require resolution. |
| Docker volume ownership/permissions | Container runs as root today; preserve file modes and verify writable volume. Operator backup/ownership procedure must be documented before enabling migration in compose. |
| Legacy source has no server key (v1) | Normal initialization may create one; record that no key existed rather than claiming preservation. |

### 2.6 Rollback

- Stop the new server. Preserve the current `rete.db` (and sidecars) before any
  rollback action.
- If no post-migration writes need to be kept, move `rete.db` aside and restore
  the archived `airhand.db` set from the migration backup to its original name,
  then run the pinned pre-gate server against it.
- If post-migration writes must be kept and the old binary supports schema 3,
  checkpoint the current `rete.db` through SQLite and copy it to `airhand.db`
  (with its own consistent snapshot), then start the old binary; verify fixed
  and retired codes. Do not rename a live WAL database file directly.
- Rollback loses nothing if done before new writes; after new writes, either use
  the reverse copy or explicitly record that code assignments made after
  cutover are lost. Hosts holding codes issued only after cutover may need
  re-registration. Restoring the old certificate/key from the same backup keeps
  client fingerprints valid.

### 2.7 Validation tests and evidence

Required tests (new or extended under `server/src/codes.rs`, the migration
module or `server/tests/`; the opt-in baseline already covers snapshot/WAL/
conflict/idempotency cases in `server/tests/db_migrate_cli.rs` and
`db_migrate.rs` unit tests, while default-path wiring and Docker smoke remain
future):

- v1/v2/v3 legacy fixtures migrate to `rete.db`; `server_key`, fixed rows,
  retired rows and `prev_hash` are preserved byte-for-byte.
- A legacy database with committed WAL frames not yet checkpointed migrates
  with those rows present; a stale/empty `-shm` is not treated as data.
- Restart after migration is idempotent and does not migrate again; a second
  start with only `rete.db` succeeds.
- Both-files conflict, corrupt source, newer schema, unwritable directory, disk
  full simulation and crash injection before/after publish produce the required
  fail-closed state; no empty `rete.db` appears on failure.
- Concurrent migration guard test; stale guard recovery test.
- Fixed codes still reclaim and retired codes remain unavailable after
  migration; stats/log line reports `rete.db`.
- Path resolution tests: `RETE_DB` wins over `AIRHAND_DB`; explicit override
  bypasses automatic sibling migration; default path follows resolved cert
  directory.
- Docker/deploy smoke test on a copy of a legacy `data/` volume with cert,
  `airhand.db`, `-wal` and `-shm`; verify startup and rollback.

Evidence commands to run on the implementation fingerprint (not run for this
accepted design): `cargo test -p rete-server`, the repository workspace
tests, and the recorded Docker smoke/rollback transcript. Attach fixture
definitions, command output and final commit SHA.

### 2.8 Accepted decisions (2026-12-26)

Accepted by `M2-decision-record.md` D2; the `c984fd8` helper baseline does not
implement them.

- Final default filename: `rete.db`; an existing deployment may keep an
  explicit legacy path via `AIRHAND_DB`. `RETE_DB` is primary and `AIRHAND_DB`
  is a legacy fallback for one major.
- Migration trigger: automatic one-time startup migration from `airhand.db`
  when `rete.db` is absent and no explicit override is set.
- Conflict handling: fail closed when both files exist; do not guess or merge.
- Backup/archive retention: archive the legacy set and keep it until
  post-upgrade verification; retain a pre-migration backup per operator policy.
- Deployment/volume ownership policy and Docker upgrade instructions remain
  M2-07/ops implementation evidence (not decided values by this record).
- Compatibility window for `AIRHAND_DB` versus `RETE_DB`: one major release
  (legacy fallback), per D2.

## 3. Audit log and grant ledger paths

### 3.1 Baseline state (pre-gate)

- `crates/rete-audit/src/paths.rs` hardcodes legacy directories and filenames:
  - Windows system scope: `%ProgramData%\airhand\audit.log`
    (SYSTEM and Administrators only; Windows ACL setup is specified but not
    enforced by this Rust module).
  - macOS system scope: `/Library/Application Support/airhand/audit.log`.
  - Linux system scope: `/var/lib/airhand/audit.log`.
  - User-profile scope: `<OS user data directory>/airhand/audit.log`, where
    Windows uses `%APPDATA%`, macOS uses `~/Library/Application Support`, and
    Linux uses `$XDG_DATA_HOME` or `~/.local/share`.
- Sidecars are `audit.lock` and `grants.log` beside the log
  (`audit_lock_path`, `grant_ledger_path`). Unix permissions are enforced as
  directory `0700` and files `0600`; `prepare_audit_storage` creates the log
  and tightens files. The grant ledger is opened beside the audit log, created
  lazily/at open, and validated at startup by the host adapter.
- `client/src-tauri/src/host/audit.rs` selects system scope only for the
  Windows SYSTEM agent; other hosts use user-profile scope. `HostAuditSink`
  opens the log lazily; `open_default_grant_ledger` opens the ledger and calls
  `status` so a corrupt ledger fails closed. The audit log is fail-closed for
  risky modules through `fail_closed.rs`: `audit_unavailable` blocks new risky
  sessions and kills terminal, releases mic leases and ends files sessions.
- Format and integrity rules are frozen in PRD-3 section 11 and the format
  table: framed canonical CBOR hash chain, `audit.lock` serialization, fsync
  per append, partial-tail truncation on recovery, corrupt complete frames fail
  closed, 64 MiB/30-day retention with anchors. `grants.log` is a framed CBOR
  append ledger for grant consumption/cancellation; duplicate conflicting
  request IDs are corruption; truncated tails are rewritten; it shares
  `audit.lock`.
- Opt-in migration helper baseline (`a6a9532`):
  `crates/rete-audit/src/migrate.rs` and the
  `crates/rete-audit/src/bin/rete-audit-migrate.rs` CLI migrate
  `audit.log` and `grants.log` between explicit legacy and target directories
  without changing default paths. Copy/move preserves bytes, permissions,
  grant ledger state and the hash chain; files are staged in the destination,
  fsynced, renamed and verified; move mode removes legacy files only after
  destination durability and rolls back both target and legacy state on
  failure. Active legacy or target `audit.lock` sidecars serialize migration,
  stale locks are reclaimed through the existing lock protocol, and
  `audit.lock` is never copied. Legacy `grants.log` is validated under the
  locks (malformed complete records or conflicting request IDs fail closed).
  Conflicts fail by default (`OverwriteNew` is explicit), partial tails are
  preserved verbatim for startup recovery, other corruption fails unless
  `allow_corrupt_legacy` is set, and newly created target directories use
  private `0700` mode. Tests: `crates/rete-audit/tests/migration.rs`.
- Existing tests: `crates/rete-audit/tests/paths_permissions.rs`,
  `storage_io.rs`, `grant_ledger.rs`, `fail_closed.rs`, `audit_corpus.rs`,
  `rate_limit*.rs`, `migration.rs`; host adapter tests in
  `client/src-tauri/src/host/audit.rs`.

### 3.2 Options

- **A. Switch to `rete` directories at the gate with a one-time migration.**
  When the target directory is absent and legacy exists, migrate the complete
  audit/grants set; when both exist, fail closed.
- **B. Retain legacy `airhand` directories through M2.** Defer path migration;
  preserve existing data automatically but keep legacy paths in PRD/code.
- **C. Start a fresh chain at `rete` and ignore legacy logs/grants.** Reject as
  default: loses the active audit history and grant consumption/cancellation
  ledger, allowing previously consumed grants to be replayed and breaking the
  frozen 30-day retention expectation.

### 3.3 Accepted decision (2026-12-26; D3 implemented 2026-12-27, final evidence pending)

**ACCEPTED (D-MIG-2 / D3, option A)**, with the following path mapping and semantics:

| Platform/scope | Legacy directory | Accepted target directory (2026-12-26) |
|---|---|---|
| Windows system | `%ProgramData%\airhand` | `%ProgramData%\rete` |
| Windows user | `%APPDATA%\airhand` | `%APPDATA%\rete` |
| macOS system | `/Library/Application Support/airhand` | `/Library/Application Support/rete` |
| macOS user | `~/Library/Application Support/airhand` | `~/Library/Application Support/rete` |
| Linux system | `/var/lib/airhand` | `/var/lib/rete` |
| Linux user | `$XDG_DATA_HOME/airhand` or `~/.local/share/airhand` | same root with `rete` |

- Keep the filenames `audit.log`, `grants.log` and transient `audit.lock`
  unchanged. The format and hash chain do not embed the directory path, so a
  byte-preserving relocation preserves chain validity.
- Migrate each scope independently; never merge system and user chains. Preserve
  ownership, ACLs, restrictive modes and exact file bytes. Do not migrate a
  transient `audit.lock` over a live writer.
- Treat the set `{audit.log, grants.log}` as one unit. Either may legitimately
  be absent only in defined cases: an audit log without a grant ledger means no
  grants consumed yet; a grant ledger without an audit log is possible because
  ledger opening creates `grants.log` independently and must still be migrated.
  A present-but-corrupt file fails closed. `audit.lock` is writers' state, not
  durable data.
- On migration failure, risky modules must remain failed closed with
  `audit_unavailable`; do not append to a new empty chain at the new path while
  legacy state exists.
- Baseline helper note: `migrate.rs` implements file-level copy/move between
  explicit paths with staged destination files and legacy/target lock
  acquisition. As of 2026-12-27 automatic default-path selection, startup
  invocation, directory rename strategy and retention policy are implemented;
  Windows ACL/rollback/final CI evidence remains M2-07/M2-11.

### 3.4 Migration steps

1. **Quiesce all writers for the scope.** Stop the host/agent/service and any
   process that opens the default audit path. Do not migrate while a live host
   can append. Serialize migration with both legacy and target `audit.lock`
   sidecars, acquired through the existing lock protocol in deterministic
   absolute-path order (as the opt-in helper does); do not invent a separate
   parent-directory migration guard.
2. **Check lock state.** Inspect legacy and target `audit.lock`: a live holder
   (unexpired or process alive) waits up to the lock timeout and then aborts
   migration without changing stored data. A stale lock is reclaimed by the
   existing lock protocol (age plus dead-holder check) and never steals a live
   writer's lock. Both locks are released after migration and `audit.lock` is
   never copied into the target as durable data.
3. **Resolve and validate legacy set.** Check target/legacy existence:
   - target absent, legacy absent: fresh start at target;
   - target absent, legacy present: migrate;
   - target present, legacy absent: normal new-path start;
   - both present: fail closed and name both directories; do not compare mtimes
     or merge.
   Validate the legacy chain without modifying it: scan complete frames,
   verify anchors/hash chain/record rules; a partial trailing frame is allowed
   as recoverable tail residue and will be truncated by normal startup recovery
   after cutover. A corrupt complete frame fails migration. Validate
   `grants.log` framing/uniqueness similarly; any conflict/corrupt record fails
   closed. Verify the legacy directory is not a symlink/reparse point that
   escapes the intended scope.
4. **Verify/protect permissions.** On Unix, require the legacy directory/files
   to be private or tighten them only as allowed by the frozen spec
   (`0700` directory, `0600` files) while preserving owner/group where possible.
   On Windows, verify/record the ACL: SYSTEM + Administrators for system scope,
   current user for user scope. A migration must not create a target with
   inherited broader access; if ownership/ACL cannot be preserved or verified,
   fail closed before cutover.
5. **Cut over atomically.** Prefer a same-filesystem atomic rename of the legacy
   directory to the target name. This preserves all file bytes, inodes,
   ownership, Unix modes and Windows security descriptors. Before rename,
   ensure both names share the same parent filesystem; on Windows ensure no
   open handles. If a same-parent rename is impossible, use a staged sibling
   directory with `0700`/private ACL, copy bytes preserving metadata, fsync
   every file and the staging directory, verify digests/chain, then rename
   staging to target; retain the legacy directory until verification completes
   and then archive it. Never copy `audit.lock` into the target.
6. **Open and recover at target.** Open the log at the new path with normal
   startup recovery (partial-tail truncation only; corrupt complete frames still
   fail closed). Open the grant ledger and validate its persisted state so a
   previously consumed/cancelled grant remains so. Verify a new append extends
   the existing chain and passes verification. If startup recovery or ledger
   validation fails, do not accept risky-module sessions; follow rollback.
7. **Finalize.** Once the new scope has opened and verified, remove/archive the
   legacy directory if it was copied rather than renamed; keep a migration
   record with source/target path, digests, permissions and rollback location.
   Old binaries must not be allowed to create a new legacy directory during the
   compatibility window; if they do, the next new start sees both and fails
   closed until resolved.

### 3.5 Failure modes

| Failure | Required behavior |
|---|---|
| Both target and legacy directories exist | Fail closed, report both; no append to either new path. |
| Live legacy/target `audit.lock` or running old host during cutover | Wait up to lock timeout, then abort without changing storage; report busy. |
| Corrupt complete audit frame, bad chain/anchor, bad ledger record or duplicate conflicting grant | Fail closed; preserve legacy; no new empty chain. |
| Partial tail only | Allowed; normal recovery truncates at the new path under lock; record truncated bytes. |
| Permission/ACL/ownership failure | Fail closed; do not leave a world-readable target. |
| Stale lock | Reclaim through the existing legacy/target lock protocol (age plus dead-holder check); remove locks after migration, never copy `audit.lock` as data. |
| Disk full, fsync or staged-copy failure | Staging removed or retained for diagnosis; legacy untouched; target not visible. |
| Rename/cross-device or open-handle failure (Windows sharing) | Fall back to verified staged copy only if allowed; otherwise fail closed. |
| Crash during copy/rename | Recover from marker/staging state; never publish partial target. If rename already happened, target is complete; verify and continue. |
| Crash after target open/recovery | Legacy preserved if copied; new chain remains authoritative; rollback can move it back. |
| Scope mismatch (system vs user, wrong env roots) | Resolve scope explicitly, fail closed if two scopes target the same directory; never merge chains. |
| Audit unavailable after migration | `audit_unavailable` for risky modules; running terminal killed, mic leases released, files sessions ended per current fail-closed contract. |

### 3.6 Rollback

- Stop the new host/agent and confirm `audit.lock` is not held. If the migration
  used atomic directory rename and the new directory contains only post-cutover
  records, rename the `rete` directory back to the legacy `airhand` name; the
  chain remains valid because the format does not encode the path. This also
  restores `grants.log` and its consumption history without losing post-cutover
  entries.
- If a staged copy was used, stop writers, verify the current target, move it
  aside, restore the archived legacy directory (or copy current target back to
  legacy if post-cutover records must be retained), then start the old binary.
- Ensure no second directory remains at the other name; two directories are an
  ambiguous conflict on the next migration/start. Rollback to a pre-cutover
  archive loses post-cutover audit/grant entries and must state that window.

### 3.7 Validation tests and evidence

Required tests (extend `crates/rete-audit/tests/` and
`client/src-tauri/src/host/audit.rs`; the opt-in helper baseline already covers
copy/move, byte/permission preservation, conflicts, stale/live locks and
rollback in `crates/rete-audit/tests/migration.rs`, while default-path
wiring, directory-level rollback and platform ACL evidence remain future):

- Platform/scope path tests for all six rows above; current `paths_permissions.rs`
  expectations updated to the decided values.
- Legacy `audit.log` + `grants.log` migrate with identical bytes; chain verifies;
  consumed and cancelled grants remain consumed/cancelled and cannot be replayed.
- Partial tail recovers at target; corrupt complete frame and corrupt/conflicting
  grant ledger fail closed; audit unavailable produces `audit_unavailable` and
  fail-closed side effects.
- Permissions: Unix dir `0700`, files `0600`, ownership retained; Windows ACL
  evidence for system (SYSTEM + Administrators) and user (current user) scopes.
- Conflict tests: both directories; live lock; stale lock; read-only parent;
  rename failure/open handle; staged-copy fsync/rename crash injection.
- Idempotent restart; old path is not recreated by new code; rollback rename
  back preserves post-cutover chain and ledger.
- Scope isolation: Windows system and user migrations do not interfere.

Evidence commands/artifacts to run on the implementation fingerprint (not run
for this accepted design): `cargo test -p rete-audit`, host audit tests
(`cargo test --manifest-path client/src-tauri/Cargo.toml audit`), audit corpus
tests, Windows ACL verification output, migration fixture transcripts and final
CI run. The normative PRD-3 path wording was updated on 2026-12-26
(`M2-decision-record.md` D3) to the accepted `rete` paths and one-time
migration rule; implementation evidence remains M2-07.

### 3.8 Accepted decisions (2026-12-26)

Accepted by `M2-decision-record.md` D3; the `a6a9532` helper baseline does not
implement them.

- Final paths/values: `rete` directories for system and user scope per the
  table above; migrate each scope independently.
- Migration trigger/conflict: accepted one-time migration from legacy `airhand`
  paths when the new path is absent; both present fails closed.
- Legacy logs/grants: keep bytes, hash chain, grants and permissions; archive
  or retain legacy as documented; `audit.lock` is not copied as data.
- Windows ACL ownership and migration actor: implementation/ops detail remains
  M2-07 evidence (SYSTEM/metrics rules preserved; no broader inherited access).
- Fail-closed UX/recovery wording and any non-risky grace: implementation
  detail; no grace period added by this decision.
- PRD-3 normative text update: completed 2026-12-26 in PRD-3 section 11 and
  format table; implementation tracked by M2-07.

## 4. Updater asset names, manifest names and profile qualification

### 4.1 Baseline state (pre-gate)

- Base build identity `client/build-identity.json` has
  `update_channel_prefix: "stable"` and
  `update_asset_name: "Airhand_{version}_{profile}_{target}"` (`b815a9f`).
  Base templates may use optional `{profile}` with `{version}` and `{target}`;
  the compiled profile is `full`, `controller` or `agent`. Templates without
  `{profile}` remain valid for compatibility. The legacy template is derived by
  removing `{profile}` and one adjacent `_` or `.`
  (`Airhand_{version}_{target}`).
- Release workflow `.github/workflows/release.yml` publishes
  profile-qualified `Airhand_<version>_<profile>_<target>` assets for Windows,
  macOS, Linux, Android and iOS using `AIRHAND_PROFILE`. When the profile is
  `full`, it also copies byte-identical legacy
  `Airhand_<version>_<target>` aliases before checksums (at the pre-gate
  baseline; post-gate the canonical family is `Rete_*` with legacy `Airhand_*`
  aliases). `SHA256SUMS.txt` is generated over all files in `dist/`, so it
  includes both asset families; the release notes Downloads table currently
  links only the profile-qualified names, not the legacy aliases. The
  compatibility manifest `Airhand-update.json` is emitted when update signing
  keys are configured.
- `.github/scripts/sign-update.mjs` renders base names from
  `client/build-identity.json` and the selected profile, signs UTF-8 payload
  bytes with P-256, writes `Airhand-update.json` with `wx`, and uses payload
  format `airhand-update-v1`. Base payloads contain `repo`, `version`,
  `prerelease` and `assets` only; the signed `assets` map includes both the
  profile-qualified key and, for `full`, the byte-identical legacy alias key.
  White-label payloads add `brand_id`, `profile`, `channel` and
  `signing_key_id`, and require a branded template with `{brand}`,
  `{profile}`, `{version}`, `{target}`.
- Desktop updater: `client/src-tauri/src/config/build_info.rs` renders base
  names from the identity and compiled build profile; candidate names put the
  profile-qualified name first and accept the legacy profile-less name as a
  fallback for `full` only (`controller`/`agent` accept only their own
  profile). `client/src-tauri/src/update/manifest.rs` verifies the P-256
  signature and `airhand-update-v1`, binds `repo`, `version`, `prerelease`,
  and selects the asset by exact rendered name. For a base build it **rejects
  any manifest containing `brand_id`, `profile`, `channel` or
  `signing_key_id`**. The manifest URL is hardcoded as
  `.../releases/download/v<version>/Airhand-update.json` in
  `client/src-tauri/src/update/install.rs`. `pick`/`pick_named` discover
  releases by finding the exact rendered asset name in preference order.
  Staging names include `airhand-update-`, `.Airhand-update-` and
  `.Airhand-old-`.
- Android: `android/app/src/main/java/app/airhand/android/core/Update.kt`
  renders from compiled `UPDATE_ASSET_NAME`/brand/channel/profile metadata,
  accepts optional `{profile}` in base templates, and fetches
  `Airhand-update.json`; `UpdateManifest.kt` rejects branding/profile fields
  on base builds. Its asset suffix is `android.apk`; base template is
  `Airhand_{version}_{profile}_{target}` with legacy fallback for `full`.
  Downloaded APKs are cached under `cacheDir/update`.
- iOS: `ios/Airhand/Core/Updater.swift` currently checks releases and opens the
  release page (no self-install); it uses the same optional `{profile}` base
  template with legacy fallback for `full`, compiled Info.plist update
  metadata, and suffix `ios-unsigned.ipa`.
- Profile selection is wired for update names; accepted D-MIG-3 / D6 fixes the
  profile-qualified canonical template + `full` legacy alias for one major
  while M2-09 implementation remains. `Profile` defines `full`, `controller`,
  `agent`, `relay`, `web-console`, and M2 packaging targets
  full/controller/agent on client platforms. `M2-preconditions` records the
  `b815a9f` baseline and accepted decisions. White-label builds already have
  brand/profile/asset/key binding and cross-brand/cross-profile rejection tests.
- Base update-template validation now accepts optional `{profile}`:
  `crates/rete-module/src/entitlement/build_identity.rs` and
  `scripts/mobile/white-label-config.mjs` allow `{version}`, `{target}` and
  (separated by `_`/`.`) optional `{profile}` for base identities; white-label
  templates keep their required `{brand}`/`{profile}` contract. Desktop
  `config/build_info.rs`, `rete-entitlement` build emission, Android
  `Update.kt`, iOS `Updater.swift` and release/mobile scripts substitute the
  compiled profile and derive the legacy template when `{profile}` is present.

### 4.2 Options

- **A. Dual-publish at the gate.** Publish profile-qualified Rete assets and a
  profile-aware manifest scheme for new clients, while also publishing
  legacy-compatible `Airhand_<version>_<target>` assets and legacy-shape
  manifest data for already-installed clients during a documented compatibility
  window.
- **B. Keep legacy base asset naming through M2.** Apply profile IDs only to
  white-label/multi-profile channels. Profile packaging would still collide for
  base full/controller/agent artifacts; not acceptable if M2 packages multiple
  base profiles under the same tag.
- **C. Hard switch asset/manifest names.** Breaks auto-update for installed
  base clients: old desktop/Android/iOS code searches old asset names,
  `Airhand-update.json`, and rejects base manifests with branding fields.

### 4.3 Accepted decision (2026-12-26; D6 Rete assets + legacy aliases executed 2026-12-27)

**ACCEPTED (D-MIG-3 / D6, option A)**, with a conservative manifest
compatibility rule. The `b815a9f` baseline implements the pre-gate
Airhand-prefixed profile-qualified template, profile selection, legacy `full`
aliases and dual manifest keys. **Post-gate status (2026-12-27):** the rename
gate executed the Rete prefix (`Rete_{version}_{profile}_{target}`) and keeps
publishing legacy `Airhand_*` compatibility aliases for one major; manifest
filename `Airhand-update.json` and legacy base shape stay compatible, with
`rete-update-v1` primary and `airhand-update-v1` dual-accepted for one major.
Release-notes dual listing, removal gate and final release evidence remain
M2-09/M2-11 (section 4.8).

- Base asset template (accepted rule): profile-qualified canonical template
  plus a `full` legacy alias for one major. Baseline template
  `Airhand_{version}_{profile}_{target}` and legacy alias
  `Airhand_<version>_<target>` stay compatible through the rename gate; after
  the gate, publish Rete profile-qualified assets plus legacy-compatible assets
  for one major (client profiles `full`, `controller`, `agent`, and any
  profile packaged by M2). The exact rendered Rete template is documented by
  M2-09 without breaking the profile-qualified canonical + legacy-alias rule.
  White-label asset templates keep their existing brand/profile/version/target
  contract and brand-key trust tests.
- Keep the release manifest filename `Airhand-update.json` and its **legacy
  base payload shape** during the window. The signed `assets` map contains both
  the legacy asset names and the new profile-qualified asset names for the
  `full` profile (`b815a9f` baseline). `SHA256SUMS.txt` includes both asset
  families because it is generated after the legacy aliases are copied. The
  current release notes Downloads table links only the profile-qualified asset
  names; listing legacy aliases there too remains an accepted compatibility
  requirement, not yet implemented (M2-09). Old base clients continue to find and
  verify the legacy manifest and legacy asset; new clients select only the
  exact profile-qualified asset rendered for their compiled profile. A missing
  or wrong profile asset is rejected, not silently replaced by another
  profile's asset. No branding/profile field is added to the base manifest
  during this window because old base verifiers reject those fields.
- **Manifest-level profile qualification:** accepted D6 keeps the baseline
  legacy-compatible base manifest shape (no base profile field) during the
  window. If a later follow-up requires the manifest itself to declare
  `profile` or be per-profile, use a second compatibility manifest (for example
  legacy `Airhand-update.json` plus profile-qualified `Rete-update-<profile>.json`,
  each signed) so old clients still get a legacy-shape manifest. Do not add a
  profile field to the only manifest while old clients are supported.
- **Format string (accepted compatibility):** keep `airhand-update-v1` for the
  legacy-compatible manifest during the window and preserve baseline payload
  compatibility. **Post-gate (2026-12-27):** use `rete-update-v1` as the new
  primary format/domain with legacy `airhand-update-v1` dual-accepted for one
  major per appendix E; manifest filename `Airhand-update.json` remains for
  compatibility.
- **Channel (accepted):** keep the current single base channel
  (`stable`/`prerelease` prefix) with profile encoded in asset names; keep
  legacy assets discoverable on the legacy channel. Separate per-profile
  channels are not part of D6 and require a separate follow-up.
- **Legacy window:** keep legacy assets and the legacy manifest on every
  release for one major release after the first Rete release, with a recorded
  removal gate. Never delete or overwrite assets from an already-published
  release needed by installed clients.

### 4.4 Migration steps

1. **Accepted decisions recorded (2026-12-26); schema/implementation
   pending.** The accepted rule fixes the profile-qualified canonical template
   + `full` legacy alias for one major, keeps the legacy-compatible base
   manifest/shape and current channel, and pins the legacy window to one major
   with a recorded removal gate. The `b815a9f` baseline already updated
   `client/build-identity.json`, base identity validation and profile wiring
   for the Airhand-prefixed template; remaining Rete/rendered-template and
   release-note changes must keep `BASE_*` constants synchronized or derived
   and are implemented in M2-09.
2. **Compile profile and asset identity.** Ensure desktop, Android and iOS
   builds resolve the profile and render the exact same template. Base builds
   keep exact-name matching; reject a manifest whose signed asset map lacks the
   expected profile asset or has a malformed/mismatched template.
3. **Extend release CI.** Produce all profiles and targets under the decided
   names; assert collision-free naming across profiles; copy each artifact to
   both its profile-qualified name and the legacy alias; build legacy and
   profile manifests (if separate), sign each with the configured key, and
   ensure `SHA256SUMS.txt` and release notes include both sets. Baseline
   `b815a9f` covers `full` profile publication, legacy aliases, checksum
   coverage of both asset families and dual manifest keys (legacy aliases are
   currently absent from the release notes Downloads table). Keep checksums and
   manifest asset keys aligned.
4. **Update manifest verification.** Desktop `manifest.rs`, Android
   `UpdateManifest.kt` and the iOS release selection path must:
   - accept legacy manifests for base compatibility only as decided;
   - require the exact compiled profile-qualified asset (no fallback to another
     profile);
   - enforce signature, repo/version/prerelease and, when present, brand/
     profile/channel/key fields;
   - preserve white-label cross-brand/profile/channel/key rejection.
   Keep the manifest URL logic compatible with the decided manifest name(s).
5. **Bootstrap release and compatibility evidence.** Publish a release that
   contains both asset families and legacy manifest data. Verify old installed
   base clients can discover, verify and install it; then verify new clients
   select their own profile and reject cross-profile assets. Do not move the
   legacy window endpoint until evidence is attached.
6. **Retire legacy names only at the recorded gate.** At retirement, publish a
   final release with clear notes, update clients/docs/CI, and only then stop
   dual-publishing. Existing installed old clients still need a path to update
   if they are within the supported window; do not strand them silently.

### 4.5 Failure modes

| Failure | Required behavior |
|---|---|
| Old client cannot find legacy asset/manifest | Keep dual-publish until window end; old client must not be offered a release it cannot consume. Release test covers previous base version. |
| Old base client sees profile/brand fields in its only manifest | Reject; hence keep base manifest legacy-shape or publish separate legacy manifest. |
| Asset name collision across profiles/targets | CI fails before publish; no overwriting in release assets. |
| New client selects another profile's asset | Fail verification/selection; exact compiled profile match only. |
| Missing/wrong profile metadata or template | Fail closed (no silent fallback to legacy name for a new profile, unless explicitly specified). |
| Signature/key/format mismatch, tampered manifest/asset | Reject; no install. Wrong domain during dual-accept window rejected. |
| SHA256SUMS/release notes mismatch | CI fails; old fallback digest path may otherwise break. |
| White-label regression | Existing brand/profile/channel/key tests must remain green; cross-brand assets rejected. |
| Release overwritten or assets deleted | Release assets immutable; preserve old release contents. |
| Rollback to earlier binary | Older binary uses legacy asset/manifest; keep compatibility assets available; plan manual pin if a release is withdrawn. |

### 4.6 Rollback

- Prefer publishing a corrected release that still contains both legacy and
  profile-qualified assets and valid signatures. Because releases use immutable
  version tags, do not mutate published artifacts; if a bad release must be
  withdrawn, publish a forward fix with the same compatibility sets.
- Old binaries remain on the legacy path; new binaries can be reinstalled from
  the previous or fixed release. Android needs the same signing key for the
  same applicationId; iOS is release-page based, so keep downloadable assets.
- If a profile-specific manifest/schema causes rejection, fall back to the
  legacy-compatible manifest and legacy assets for that release while keeping
  new clients on a template they can verify; document which manifest each
  client reads.

### 4.7 Validation tests and evidence

Required tests and evidence (implementation fingerprint):

- `.github/scripts/sign-update.test.mjs`: legacy shape, profile-qualified
  templates, both asset families in one manifest, per-profile manifest if
  chosen, no profile field for old base clients, format dual-acceptance,
  signature/tamper rejection, white-label regression.
- Desktop updater tests under `client/src-tauri/src/update/` and
  `client/src-tauri/src/config/build_info.rs`: old/base compatibility, profile
  selection/rejection, missing asset, manifest URL/name, wrong
  channel/key/domain; fixture with previous-release client behavior.
  `b815a9f` added baseline profile/legacy-alias tests in
  `.github/scripts/sign-update.test.mjs` and desktop `update` tests; remaining
  matrix/evidence items still require the final fingerprint.
- Android `android/app/src/test/java/app/airhand/android/core/UpdateCheckTest.kt`
  (or new tests) and iOS `ios/Tests/UpdateTests.swift`: exact profile asset
  selection, cross-profile rejection, legacy compatibility.
- Release dry-run: enumerate assets for every profile/target; assert no
  collisions; verify `SHA256SUMS.txt`, release notes, signed manifests and
  `assets` keys match; attach artifact listing.
- Install/update matrix: previous installed base (desktop, Android, iOS
  release page) discovers and installs the dual-published release; new profile
  builds update to their own profile; a different profile's asset is rejected.
  Include white-label fixtures and origin/key separation.

Evidence commands: `node --test .github/scripts/sign-update.test.mjs`,
`node --test scripts/mobile/white-label-config.test.mjs`, desktop updater
tests, `cd android && ./gradlew test`, iOS `xcodebuild test` (or documented
Swift test command), release artifact listing and CI run link. These are future
implementation evidence, not claimed here.

### 4.8 Accepted decisions (2026-12-26)

Accepted by `M2-decision-record.md` D6 (and related D5/P7); the `b815a9f`
template baseline does not complete implementation.

- Base asset template: profile-qualified canonical template + `full` legacy
  alias for one major; keep baseline compatibility, and after the rename gate
  publish Rete profile-qualified assets plus legacy-compatible assets for one
  major. Record the one-major removal gate in M2-09.
- Manifest: keep the legacy-compatible base manifest shape/filename and dual
  manifest keys during the window; do not add a base profile field under D6.
  A per-profile/second manifest is a follow-up only.
- Format/signing domain: keep `airhand-update-v1` baseline shape during the
  window; signing/derived domain changes follow appendix E 1-major dual
  acceptance and are not changed by D6 alone.
- Channel: keep the current single base channel with profile encoded in asset
  names; per-profile channels are a separate follow-up.
- Keys: key/certificate material stays unchanged (D5); brand update signing
  keys are separated per brand in release secrets with manufacturer custodian
  (P7).
- Platform behavior: keep iOS release-page and Android existing update-path
  behavior; white-label per-brand release jobs remain M4; legacy asset names
  are not retired early before the one-major compatibility window ends.

## 5. Tauri, Android and iOS app IDs, stored data, App Group and URL scheme

### 5.1 Baseline state (pre-gate)

| Surface | Current values and paths | Code locations and coupling |
|---|---|---|
| Base identity | `product_name: Airhand`, `bundle_id: app.airhand.client`, `application_id: app.airhand.android`, `data_path: airhand` | `client/build-identity.json`; validated by `rete-module/src/entitlement/build_identity.rs` and mobile resolver; `BASE_*` duplicates remain in `crates/rete-module/src/entitlement/white_label.rs` |
| Desktop packaging | Tauri identifier `app.airhand.client`; productName `Airhand`; build.rs overrides from base identity | `client/src-tauri/tauri.conf.json`, `client/src-tauri/build.rs`, `crates/rete-entitlement/src/build_identity_build.rs`; macOS adapter verifies candidate `CFBundleIdentifier` equals compiled `BUNDLE_ID` |
| Desktop stored data | Windows: `config.toml` beside executable in install dir; console per-user files (`window-size.json`, `wallpaper`) under Tauri local app data; macOS: `~/Library/Application Support/app.airhand.client/config.toml`; Linux: `$XDG_CONFIG_HOME/airhand/config.toml` (or `~/.config/airhand`) | `client/src-tauri/src/config.rs` (`path`, `BUNDLE_ID`, `DATA_PATH`), `lib.rs` (`user_file`, `user_file` path), `windows/hooks.nsh` (`$APPDATA\${BUNDLEID}`, `$LOCALAPPDATA\${BUNDLEID}`); `config.toml` holds code, devices, host/controller keys, pairing, server trust, UI settings; Windows DPAPI entropy strings are frozen compatibility values in `config.rs` |
| macOS permissions/identity | TCC reset by bundle ID during update/uninstall; caches/preferences/crash reports keyed by bundle ID; Core Audio microphone device UID derived from `BUNDLE_ID` | `client/src-tauri/src/update/install.rs` (`find_app`, `tccutil`, bundle check), `uninstall.rs`, `host/mic/native.rs`; login item is app-bundle based |
| Android | namespace `app.airhand.android`; base applicationId from build identity (`app.airhand.android`), debug suffix `.debug`; release package used by installer receiver | `android/app/build.gradle.kts` (`namespace`, `applicationId`, `RELEASE_APPLICATION_ID`), `AndroidManifest.xml` (`${applicationId}.clipfiles` provider), `core/Update.kt` (`canInstall` package check) |
| Android stored data | JSON files in app `filesDir`: `settings.json`, `devices.json`, `host.json`, `pairing.json`, `shortcuts.json`, `game.json`, crash logs; legacy download dir under `getExternalFilesDir(...)/Airhand`; backups/device transfer disabled | `android/app/src/main/java/app/airhand/android/data/Stores.kt`, `data/Shortcuts.kt`, `data/GameLayouts.kt`, `core/CrashLog.kt`, `core/ClipFiles.kt`, `res/xml/data_extraction_rules.xml`, `AndroidManifest.xml` (`allowBackup=false`) |
| iOS | main bundle `app.airhand.ios`; extension `.broadcast`; tests `.tests`; App Group `group.app.airhand.ios`; URL scheme `airhand`; display/data path fallback `Airhand`/`airhand` | `ios/project.yml`, `ios/scripts/build-ipa.sh` / `sim-run.sh`, `ios/Shared/SharedStore.swift`, `ios/Airhand/App.swift` (`.onOpenURL`), `ios/Airhand/Core/AppModel.swift` (`airhand://connect/...`, host `connect`/`c`), `ios/Airhand/Core/Updater.swift` |
| iOS stored data | Files in App Group container subdirectory `Airhand`: `settings.json`, `host-trust.json`, `identity.json`, `host.json`, `pairing.json`, `host-live.json`, `host-command.json`; fallback to app `Application Support/Airhand` when no App Group; backup excluded | `ios/Shared/SharedStore.swift`, `HostRunner.swift`, `Session/*`, `Airhand/Core/Devices.swift`; extension reads same group |
| Android/iOS URL schemes | iOS only: `airhand` URL scheme; Android currently has no custom scheme (only internal content/settings intents) | `ios/project.yml`, `AppModel.open`; Android manifest search |

Note: PRD-rest appendix E lists iOS identifiers as `airhand.ios`/`airhand_ios`,
while the actual bundle IDs are `app.airhand.ios` with `.broadcast` and `.tests`
extensions (the Rust crate/library names were pre-gate `airhand-ios`/`airhand_ios`,
now `rete-ios`/`rete_ios`). This
document treats the actual bundle IDs, `group.app.airhand.ios` and URL scheme
`airhand` as the migration baseline; the appendix wording is a known factual
gap recorded in `M2-preconditions.md` section 7.

### 5.2 Options

- **A. Keep legacy package/bundle IDs, App Group, URL scheme and base storage
  namespace through M2; change display/product name only.** Preserve automatic
  update continuity, store listings, TCC/permission records, Core Audio UID,
  App Group container access and existing data with no container move.
- **B. Adopt Rete-branded IDs, App Group and URL scheme at the gate.** Requires
  a separate one-time ID/container migration; desktop/macOS/Android/iOS update
  and store continuity are affected, and cross-ID upgrades are not automatic
  on all platforms.
- **C. Dual-track indefinitely:** old IDs for existing stores/updates and new
  Rete IDs for new listings, with a dual-ID compatibility window.
- Additional independent toggles: changing `data_path` from `airhand` to `rete`
  (Linux config dir, Windows VDD settings dir, white-label base validation),
  renaming the iOS shared subdirectory `Airhand` -> `Rete`, and adding a
  `rete://` URL scheme alias while retaining `airhand://`.

### 5.3 Accepted decision (2026-12-26; D1 legacy retained after 2026-12-27 gate)

**ACCEPTED (D-MIG-4 / D1, option A)**, limited to M2 unless a later decision explicitly chooses B:

- Keep `app.airhand.client`, `app.airhand.android`, `app.airhand.ios`,
  `app.airhand.ios.broadcast`, `app.airhand.ios.tests`,
  `group.app.airhand.ios`, the `airhand` URL scheme and base
  `data_path = "airhand"` (and the `Airhand` iOS shared subdirectory) through
  M2. Change product/display names to Rete where they are not package identity.
- Rationale: these IDs gate update identity (`install.rs` checks candidate
  bundle ID), macOS TCC/permission records and Core Audio UID, Android package
  data/update receiver, iOS App Group/extension sharing/URL handling, and store
  listings. Keeping them makes stored-app-data migration **N/A for the default**
  while still requiring verification that new builds read legacy containers.
- Optional additive compatibility is not part of accepted D1: register a
  `rete://` alias alongside `airhand://` only if separately approved; keep
  `airhand://` through M2 and do not remove it early.
- Implementation of the accepted values is M2-06/M2-07; no ID or container
  value is changed by this decision record. If a later decision selects B or
  changes `data_path`, apply the full procedures below.

### 5.4 Option B / container-change migration steps

#### 5.4.1 Desktop bundle ID and stored data

1. Record old/new bundle IDs (and `data_path` if changed), store/update account
   owners, signing identity and compatibility release plan. On macOS a Rete
   bundle ID cannot auto-update from an old install whose updater requires the
   old `CFBundleIdentifier` (`install.rs` `find_app`): either ship a pre-gate
   bridge release that accepts both IDs, or document manual reinstall/new
   listing. Keeping the old bundle ID until a bridge release exists is strongly
   preferred.
2. Stop the old desktop app, tray and host service. Back up the config
   directory (`config.toml`, `host`/`controller`/`paired` sections, DPAPI
   values unchanged), Tauri per-user data (`window-size.json`, `wallpaper`),
   login-item state and any old app data paths.
3. Create the new container and migrate with the same fail-closed rules as the
   audit/DB migrations: if both old and new config directories exist, do not
   merge silently; fail closed or require operator resolution. Rename/copy
   `config.toml` with restrictive permissions (`0600`/private ACL), preserve
   bytes and comments/DPAPI ciphertext, verify TOML parses and host code/key
   sections are intact, fsync and publish atomically. Do not change frozen DPAPI
   entropy strings.
4. Update macOS paths/caches/preferences/login-item registration; old TCC
   grants are tied to the old bundle ID and must be re-granted. Cleanup must
   target both old and new IDs only when explicitly migrating; never delete the
   new container on failure. Linux config directory moves only if `data_path`
   changes; migrate `~/.config/airhand` to the new path with a same-FS atomic
   rename and fail closed on both present. Windows config moves with the
   install directory migration in section 6 and does not change DPAPI content;
   if the Tauri bundle identifier itself changes, also migrate the per-user
   `%APPDATA%\<old bundle ID>` and `%LOCALAPPDATA%\<old bundle ID>` data
   directories (Tauri local app data and installer cleanup), preserving
   restrictive ACLs and resolving conflicts fail-closed.
5. Verify old data is visible after cutover, then retain old container as
   rollback until verification. Rollback: stop new app, restore old container
   or move new path back, reinstall/select old ID, and for macOS accept that new
   TCC grants do not transfer back automatically.

#### 5.4.2 Android application ID and stored data

1. An Android `applicationId` change is a new package to Android/Play: there is
   no in-place update of the old package, no inherited app data, and a separate
   store listing/account/signing setup. Current backup is disabled
   (`allowBackup=false`; all domains excluded in `data_extraction_rules.xml`).
   Plan either a new listing or explicit export/import; do not assume Google
   backup can migrate data.
2. Prefer a bridge release under the old package that exports all data files
   (`settings.json`, `devices.json`, `host.json`, `pairing.json`,
   `shortcuts.json`, `game.json`, crash logs if desired) through a user-mediated
   document/file picker or encrypted export bundle. The new Rete package
   imports it into its own `filesDir`, validates JSON/schema, writes atomically
   (`AtomicFile`), and only then reports success. A ContentProvider/shared-UID
   shortcut requires both packages installed, compatible signatures and extra
   security review; do not rely on it by default.
3. If an explicit migration is accepted, verify host/control-code secrets and
   pairing data survive; keep the old app installed until export/import is
   confirmed, then let the user uninstall it. Update the new package's
   `RELEASE_APPLICATION_ID`, provider authority (`${applicationId}.clipfiles`),
   update installer receiver, notification/accessibility labels and any output
   download directory. Ensure Android signing continuity for whichever package
   ID continues updating.
4. Rollback: keep the old package/data until success; the old app remains
   installed and functional. New package data can be exported back or left
   intact; do not uninstall the old app automatically.

#### 5.4.3 iOS bundle IDs, App Group, URL scheme and stored data

1. A new main bundle ID requires new `.broadcast` and `.tests` suffixes,
   provisioning profiles/App IDs, App Store listing/account decision and
   signing; an existing installed app does not upgrade in place across bundle
   IDs. Plan a new listing or TestFlight/manual cutover.
2. App Group migration: decide whether the new app/extension keep
   `group.app.airhand.ios` (no container move) or adopt a new group. If the
   group changes, the new app and Broadcast extension need provisioning with
   **both** old and new groups during migration so the new app can read the
   old group's `<old-group>/Airhand/*` files. On first launch, under an atomic
   migration guard and before the extension starts writing, copy/rename the
   known files to the new group/directory, verify each file, preserve file
   protection/backup-exclusion, and mark completion. Both app and extension
   must be updated together; a newer app with an older extension that still
   reads the old directory must not see a half-migrated state. If the target
   exists and source also exists, fail closed or require explicit resolution
   rather than merging pairing/settings silently.
3. If only the subdirectory changes (`Airhand` -> `Rete`) inside the same App
   Group, coordinate app/extension release identically: atomically rename the
   directory while stopped, or stage-copy/verify/rename; keep a compatibility
   read of the old subdirectory only if both versions can coexist safely.
   When no App Group is available (unsigned debug fallback), migrate within
   each app container's `Application Support` separately; do not silently
   abandon an existing App Group.
4. URL scheme: register both `airhand` and `rete` during the transition
   (`CFBundleURLTypes`), accept both in `AppModel.open`, and keep the existing
   `connect`/`c` path parsing. Decide whether the new app also claims
   `airhand`; if old and new apps coexist, iOS may choose either handler, so
   document behavior and avoid breaking shared links. Remove the old scheme
   only at a recorded later gate.
5. Rollback: restore the old app with its original bundle ID/App Group and
   restore or keep the old group data; if new writes occurred, migrate them
   back only with the same atomic/verified procedure. Do not delete the old
   group until the old app is retired and the rollback window closes.

### 5.5 Rollback

- For accepted option A (IDs/containers retained), rollback is a build
  rollback: old and new releases share the same bundle IDs, package IDs, App
  Group and data paths, so existing config/files remain readable. Stop the new
  app, reinstall the previous build, and verify config/identity/pairing data;
  no container move is needed. New-format files written by the new build must
  remain readable by the old build (or the migration release must state the
  downgrade behavior).
- For Option B, follow the per-platform rollback notes in 5.4.1-5.4.3: keep the
  old config/package/App Group until verified; restore or atomically move
  post-cutover data back if needed; reinstall the old bundle/application ID;
  re-grant macOS permissions; expect Android/iOS old listings not to receive
  new-ID writes. Never delete the old container/group before the rollback
  window closes, and state explicitly if rollback after new container writes
  loses those writes.
- If a URL scheme alias is added, remove only the new alias on rollback while
  keeping `airhand://` working; do not leave a half-migrated App Group with two
  directories.

### 5.6 Failure modes

| Failure | Required behavior |
|---|---|
| Old and new config/container/group both exist | Fail closed or explicit operator resolution; never merge settings/pairing silently. |
| Cross-ID update attempted without bridge release | Document/make manual install path explicit; old desktop updater rejects candidate with wrong bundle ID. |
| Android new package cannot read old `filesDir` | Export/import required; old app/data remains until confirmed; no assumption of backup/migration. |
| iOS new app lacks old App Group entitlement | Migration cannot read old container; require both entitlements or explicit export/import; fail visibly rather than starting empty. |
| Extension/app version skew during App Group/dir migration | Coordinate releases; keep old path readable or fail closed; never split pairing/settings. |
| Permission/ACL/file-protection loss or backup-exclusion change | Reapply restrictive permissions and protection; verify; fail if ownership cannot be preserved. |
| URL scheme conflict/old links | Register/parse both schemes; document handler selection; keep old links working. |
| TCC/signing/permission reset (macOS) | Re-prompt/re-grant; do not claim permissions carry across bundle ID; update uninstall/update guidance. |
| Store/listing/signing mismatch | User/store confirmation required; do not migrate IDs without account/listing plan. |
| Rollback after new container writes | Preserve both until verified; restore old or copy back atomically; state any lost writes. |

### 5.7 Validation tests and evidence

- Desktop config path tests for all OSes (`config.rs`/migration module), DPAPI
  ciphertext preserved, conflict/permission failures, old-path compatibility
  until decided, TCC/bundle-ID update behavior; desktop update tests for
  same-ID continuity and bridge behavior.
- Android unit/instrumentation test for export/import and atomic store writes;
  verify provider authority/package/update receiver after applicationId change;
  install old→new flow on emulator/device; data files byte/semantic equality;
  no backup assumption.
- iOS unit tests for `SharedStore` path/migration (both group entitlement and
  no-group fallback), extension/app coordination, URL parsing for `airhand://`
  and optional `rete://`, file-protection/backup exclusion; simulator/device
  install test with signed entitlements and old group fixture.
- Artifact inspection: macOS `Info.plist` bundle/display/URL keys and
  `codesign`; Android manifest/badging (`applicationId`, provider authority,
  debug suffix), APK signing; iOS built app/extension bundle IDs, App Group
  entitlements, Info.plist URL schemes.
- Record user/store confirmation (account owner, listing strategy, trademark)
  separately; repository tests cannot prove legal/store approval.

### 5.8 Accepted decisions (2026-12-26)

Accepted by `M2-decision-record.md` D1 (and related P4/P5); the 2026-12-27
rename gate executed display/internal renames and retained the D1 legacy IDs
and containers below. Container-read verification and final evidence remain
M2-07.

- Bundle/application ID scheme: option A — keep `app.airhand.*` through M2
  (including Android applicationId and iOS bundle/extension IDs); no per-ID
  migration in M2. Option B/C remains a separate follow-up.
- Store/signing ownership: accepted P4 (manufacturer owner, customer-branded
  signing allowed) and P5 (manufacturer account default, white-label customer
  account option); actual store listings/trademark evidence and external Apple
  credentials remain pending.
- `data_path`: keep `airhand` and the iOS shared subdirectory with the kept
  legacy package identity; do not migrate Linux config/Windows VDD settings in
  M2.
- App Group/URL scheme: keep `group.app.airhand.ios` and `airhand` URL scheme
  through M2; an additive `rete://` alias is not part of D1 and needs separate
  approval. Android/iOS container migration is N/A under D1 (verify new builds
  read legacy containers).
- macOS TCC/login-item and Android/iOS manual store migration acceptance
  becomes relevant only if IDs change later; not part of M2 under D1.

## 6. Installer, service, registry and OS-visible identifiers

### 6.1 Baseline state (pre-gate)

- **Windows service and runtime names**
  (`client/src-tauri/src/winsvc/mod.rs`, `service.rs`, `agent.rs`, `ipc.rs`,
  `clip.rs`, `user.rs`, `single_instance.rs`, `host/virtual_display/*`,
  `host/mic/*`, `host/camera.rs`, `windows/hooks.nsh`):
  - Service name = `SERVICE_IDENTIFIER` from `client/build-identity.json`
    (`Airhand`); display text `Airhand`; description and failure actions are
    hardcoded; `Local\Airhand.Quit`, `Global\Airhand.Host`, named pipes
    `\\.\pipe\airhand-host-<session>` and `\\.\pipe\airhand-clip-<session>`,
    single-instance mutex/event `Local\Airhand.SingleInstance` /
    `Local\Airhand.Activate`.
  - Installer hooks define `AIRHAND_UNINSTKEY`
    `Software\Microsoft\Windows\CurrentVersion\Uninstall\Airhand`,
    `AIRHAND_USERKEY` `Software\Airhand`, Run value `Airhand`,
    `StartupApproved\Run` value `Airhand`; firewall rules by
    `airhand.exe` path; Tauri MANUKEY/MANUPRODUCTKEY registry cleanup;
    `airhand-privacy.png`; `airhand.exe --install`, `--install-user`,
    `--uninstall`, `--stop`, `--install-vdd`, `--uninstall-vdd`.
  - Virtual display: fixed instance
    `ROOT\AIRHANDVIRTUALDISPLAY\0000`, record key
    `SOFTWARE\Airhand\VirtualDisplay`, settings directory
    `%ProgramData%\<DATA_PATH>\VirtualDisplay` (currently `airhand`), INF
    `vdd/MttVDD.inf`, driver registry `SOFTWARE\MikeTheTech\...`, installer
    VDD key/Asked value.
  - Runtime device names: USB microphone product `Airhand Microphone`,
    `Airhand Test Microphone`; virtual camera/screen product names
    `Airhand Camera` / `Airhand Screen`; `TERM_PROGRAM=Airhand` for remote
    terminals; thread names `airhand-virtual-display`, `airhand-clipfiles`,
    `airhand-mic` etc.; test-only `airhand-truecolor`, `airhand-begin`,
    `airhand-done`.
- **macOS**
  (`client/src-tauri/src/awdl/helper.rs`, `helper.c`, `uninstall.rs`,
  `update/install.rs`, `login_item.rs`, `single_instance.rs`,
  `host/mic/native.rs`, `host/camera.rs`):
  - App bundle/product display name; bundle ID `app.airhand.client` (kept by
    accepted D1 section 5); update verifies bundle ID and resets TCC by
    bundle ID; uninstall uses bundle ID for config/caches/preferences/crash
    reports.
  - AWDL privileged helper label `app.airhand.awdl`; program
    `/Library/PrivilegedHelperTools/app.airhand.awdl`; plist
    `/Library/LaunchDaemons/app.airhand.awdl.plist`; socket
    `/var/run/app.airhand.awdl.sock`; greeting `airhand-awdl 1`.
  - Core Audio microphone UID `app.airhand.client.microphone.<uid>` (derived
    from bundle ID); device product names `Airhand Microphone`,
    `Airhand Camera`, `Airhand Screen`; single-instance Mach port
    `app.airhand.single-instance.<uid>`; crash report prefix
    `airhand_<UUID>.plist`; uninstall hardcoded helper paths/text.
- **Linux**
  (`client/src-tauri/linux/prerm`, `update/install.rs`, `clipfiles/linux.rs`,
  `single_instance.rs`, `host/mic/pipewire.c`, `host/mic/native.rs`,
  `host/terminal/*`):
  - Debian package/binary path `/usr/bin/airhand`; `prerm` stops
    `/usr/bin/airhand`; updater `Target::Deb` detects that exact path and
    after package install re-execs the old `exe` path.
  - Config directory uses `DATA_PATH` (`~/.config/airhand`); FUSE mount
    directory `$XDG_RUNTIME_DIR/airhand-clip/<pid>` and FSName `airhand`;
    single-instance abstract Unix socket; id/product names as above; PipeWire
    mic naming/error text `Airhand Microphone`; runtime/test names.
- Wire-frozen and persisted compatibility strings from appendix E/M2-preconditions
  (ALPN, Noise/pairing/PAKE/session labels, persisted DPAPI entropy) are out of
  scope for this section and must stay unchanged.

### 6.2 Options

- **A. Keep all legacy OS identifiers through M2.** Only display strings change.
  Lowest migration risk, but leaves install/service/registry/binary names
  inconsistent with the Rete product and binary/crate rename.
- **B. Rename every OS-visible identifier at the gate.** Requires cleanup and
  migration for service, registry, VDD device, LaunchDaemon helper, FUSE,
  package paths and device names; high risk of orphaned OS state, duplicate
  hosts/services and broken uninstall/rollback.
- **C. Hybrid staged migration.** Rename safe/process-local and required
  display/install/service identifiers with explicit legacy-aware upgrade paths;
  retain driver/privileged-helper identifiers whose migration is coupled to
  kernel/launchd state until a separately approved migration. This matches
  M2-preconditions 2.4 option C.

### 6.3 Accepted decision (2026-12-26; D4 process-local/test-only renamed, persisted legacy retained)

**ACCEPTED (D-MIG-5 / D4, option C conservative).** Freeze ALPN `airhand/1`,
`airhand-direct/1`, Noise/pairing/PAKE/secure-channel labels and persisted
DPAPI entropy; rename process-local and test-only names; keep persisted OS
identifiers (Windows service/registry/VDD, macOS helper/device names,
FUSE/install paths, single-instance/DPAPI) legacy during M2. All implementation
steps below for persisted OS identifiers are deferred unless separately
approved; only process-local/test-only renames are in M2 scope.

| Identifier group | Accepted handling at M2 gate (D4) | Migration/cleanup required |
|---|---|---|
| Thread names (`airhand-clipfiles`, `airhand-virtual-display`, `airhand-privacy-input`, `airhand-mic`, etc.) | Rename to `rete-*` (process-local) | None; process-local |
| Test/e2e-only strings (`airhand-truecolor`, `airhand-begin`, `airhand-done`) | Rename in tests only | None; verify no production occurrences |
| Single-instance IPC names (Windows mutex/event, Linux socket, macOS Mach port) | **Retain legacy through M2** | No persisted migration now; mixed old/new versions do not coordinate; optional future migration below |
| Terminal env `TERM_PROGRAM=Airhand`, log/UI text, User-Agent, notification labels | Rename display/UI text and process-local env to Rete | None; user-visible/string tests; no wire change |
| Runtime virtual device product names (`Airhand Microphone/Camera/Screen` and PipeWire labels) | **Retain legacy device names through M2** | No device-name migration now; Core Audio UID stays legacy because bundle ID stays legacy; optional future migration below |
| Linux FUSE mount dir/FSName and single-instance socket | **Retain legacy through M2** | No FUSE/install path migration now; optional future migration below |
| Windows install dir, binary (`airhand.exe`), service name/display/description, Uninstall/User/Run/StartupApproved registry keys, firewall rules, privacy image | **Retain legacy persisted OS identifiers through M2** (UI/display strings may follow product name where not persisted identifiers) | Full NSIS migration deferred; optional procedure below if separately approved |
| Linux package name/binary path (`/usr/bin/airhand`), `.desktop`/autostart entries, updater path | **Retain legacy install paths through M2** | Full dpkg transition deferred; optional procedure below if separately approved |
| macOS app bundle display name/Info.plist strings; login item/uninstall paths; bundle ID `app.airhand.client` | Display strings may change to Rete; keep bundle ID, helper/device names and persisted install paths legacy per D1/D4 | Existing updated bundle may retain legacy path due old updater; uninstall handles bundle ID/legacy cache names; no container move |
| macOS AWDL helper label/program/plist/socket/greeting (`app.airhand.awdl`, `airhand-awdl 1`) | **Retain legacy identifiers through M2** | No privileged helper migration now; new app recognizes existing helper; uninstall removes legacy helper; optional migration procedure below if approved |
| Windows virtual display device instance `ROOT\AIRHANDVIRTUALDISPLAY\0000`, record `SOFTWARE\Airhand\VirtualDisplay`, settings dir, driver INF keys | **Retain legacy identifiers/settings path through M2** | No device reinstall/display-settings loss; installer/uninstall preserves legacy VDD state; optional migration procedure below if approved |
| Wire-frozen/persisted DPAPI strings | Unchanged (frozen) | Compatibility tests only |

### 6.4 Windows installer/service/registry migration steps

1. **Legacy detection before install.** New NSIS hooks inspect both HKLM and
   HKCU legacy uninstall keys, legacy `Software\Airhand`, default legacy install
   paths, old service `Airhand`, and legacy Run/StartupApproved values. Determine
   AllUsers versus CurrentUser from the actual legacy installation (not merely
   elevation). If any new-name installation or service also exists, stop and
   fail with a clear conflict instead of installing side by side. Detect and
   handle multiple stale legacy records conservatively.
2. **Pre-install stop and backup.** Ensure elevation matches the legacy install
   mode. Run the old `airhand.exe --stop` from the detected legacy install
   directory, wait for service/tray exit, and abort if it cannot stop. Back up
   the legacy `config.toml` (and privacy image if present) with exact bytes;
   verify the backup is readable and non-empty; record old service start mode,
   running state, Run/StartupApproved state, firewall rules and VDD state.
   Never decrypt/rewrite `config.toml` (frozen DPAPI strings stay intact).
3. **Install new payload in new paths.** Copy new files to the decided install
   directory and place the preserved `config.toml` before first new-binary
   start; preserve restrictive ACLs/ownership of config. If config migration
   fails, abort before registering/removing services and restart the old
   install.
4. **Switch service and startup entries.** Register the new service (new
   identifier/display/description) with the new binary using the existing
   `--install`/`--install-user` behavior; create the new Run value and
   StartupApproved state (preserve disabled/enabled intent if technically
   possible; otherwise document the reset and test it). Create/repair firewall
   rules for the new executable path; verify service state matches recorded
   legacy intent/autostart. Keep legacy VDD instance/record/Asked state intact
   for this default.
5. **Remove legacy integration.** After the new service/paths verify, stop
   old integration (already stopped), delete the old service and its registry
   entries, old uninstall/user keys, old Run/StartupApproved values, old
   firewall rule by old program path, and old files/directories as appropriate.
   Do not delete the preserved legacy VDD key/state or a rollback backup. If
   cleanup partially fails, record it and keep the new install usable; retry
   cleanup safely; never leave two host services running.
6. **Relaunch and verify.** Restore whether the app was running (and tray/login
   behavior) after install; verify service name/path, config data (fixed code,
   paired devices, server trust), DPAPI decryption, VDD detect/install state,
   uninstall entry, firewall, Run entry and no old service. Update uninstaller
   to clean either legacy or new names when explicitly migrating/cleaning a
   previous version (and to handle rollback-installed old versions).

**Optional full VDD migration (only if user selects it):** stop old host,
record display topology/settings; run `--uninstall-vdd` (or remove legacy
device/driver/record) to clean the old instance, then install the new VDD
instance/record/settings path and restore topology; verify no duplicate MttVDD
device, preserve `%ProgramData%` data or migrate settings, and accept that
Windows display settings/device persistence may reset. Rollback reinstalls the
old instance and restores the old settings/registry backup.

### 6.5 Linux package/binary migration steps

1. New Debian package should declare transition metadata (at least
   `Replaces`/`Conflicts`/`Breaks` as supported) so installing the new package
   over the old `airhand` package removes the old package cleanly; preinst/
   prerm scripts must stop both legacy `/usr/bin/airhand` and new
   `/usr/bin/rete` processes and tolerate missing paths.
2. Install `/usr/bin/rete`; during the compatibility window keep
   `/usr/bin/airhand` as a symlink/alias to the new binary if the old updater
   needs to re-exec its original `exe` path, or update the updater relaunch
   contract in the bridge release. Do not leave a stale old binary that can run
   as a second host.
3. Configure data path: under accepted section 5 (D1), keep `data_path = "airhand"`
   so `~/.config/airhand` remains (and under D4 the install path stays legacy
   through M2); if changed to `rete`, migrate
   `~/.config/airhand` -> new path with same-filesystem atomic rename,
   restrictive `0600`/private directory permissions, conflict fail-closed and
   rollback; preserve config bytes/DPAPI-equivalent values.
4. Update `.desktop`/autostart entries and icons to Rete; remove old entries;
   FUSE mount dir/FSName becomes Rete (ephemeral; old mounts unmount on exit
   and old empty runtime directories can be swept). Verify update/package
   removal does not delete user config.
5. Rollback: install the old package, stop new process, restore/rename config
   if moved, restore old binary path/desktop entries, and verify old updater
   detection `/usr/bin/airhand` works. If the compatibility symlink remains,
   ensure rollback removes it before placing the old binary.

### 6.6 macOS migration steps and deferred helper

- Default (bundle ID kept): product/display name becomes Rete; config dir and
  Core Audio UID remain keyed to `app.airhand.client`. Update/uninstall reset
  TCC and caches using the same bundle ID; login item remains app-bundle based.
  An old updater may leave the updated bundle at the legacy `Airhand.app` path
  because it replaces the existing bundle in place; new installs use the Rete
  name. Document this residual or add an explicit path migration in a future
  updater; do not break bundle-ID-based replacement. Uninstall cleanup must
  recognize legacy crash report/cache/helper names.
- Default deferred AWDL helper: keep label `app.airhand.awdl`, program/plist/
  socket paths and greeting; verify an existing helper is detected and reused
  after product rename; update uninstall to remove it under the same legacy
  paths. No root helper migration is needed in M2.
- **Optional full helper migration if approved:** require admin; bootout old
  `system/app.airhand.awdl`; snapshot old plist/program/socket and launchd
  enable/disable state; install new Rete label paths/plist/socket with
  restrictive root ownership; bootstrap new job; verify greeting/version and
  socket ownership; remove old files. Handle failure by bootout new and
  restoring old files/plist then bootstrapping old; never leave both helpers
  holding AWDL/socket. Update uninstall to remove both during transition.
- No migration path may alter frozen wire strings or DPAPI entropy.

### 6.7 Rollback

- Stop the new service/tray/host before restoring. Keep the pre-upgrade config
  backup, legacy installer/uninstaller metadata and legacy VDD/helper state
  until the first successful release has been verified.
- **Windows:** stop the new service and tray; copy the preserved `config.toml`
  back to the legacy install directory; reinstall the old package/installer
  (or restore old files if retained); re-register the old service, Run value,
  StartupApproved entry, uninstall/user keys and firewall rule; remove the new
  service/entry points; restore legacy VDD state if it was changed; verify
  fixed code/DPAPI and no duplicate service. If post-migration changes must be
  kept, they live in `config.toml` and move back with it.
- **Linux:** stop the new process; install the previous package; remove the
  compatibility alias before placing the old `/usr/bin/airhand`; restore old
  `.desktop`/autostart entries; move config back only if `data_path` was
  changed; verify old updater detection and package removal.
- **macOS:** restore the previous app bundle at its original path/bundle ID;
  old bundle ID retains TCC/login-item identity (re-grant if signing/reset
  invalidated them); if the optional AWDL helper migration was performed, boot
  out the new job, restore the old plist/program/socket and bootstrap the old
  label, verifying only one helper runs. Keep legacy uninstall cleanup paths.
- A rollback must not leave two services/helpers/identities active or delete
  the only copy of migrated user config. State clearly that install settings
  recorded after cutover are lost if the old backup is restored instead of
  copying current config back.

### 6.8 Failure modes

| Failure | Required behavior |
|---|---|
| Legacy Windows/Removal/registry state ambiguous, both old and new installs, elevation mismatch | Abort install before modification; report detected installs/mode; no side-by-side hosts. |
| Old `--stop` fails, service/tray still running, files locked | Abort before overwrite; leave old install functional; retry after stop. |
| Config backup/restore or ACL failure | Abort before service switch and restore old state; never start new service with empty/missing config. |
| Service registration/start failure | Preserve config/backup; restore old service/install or leave old untouched; report rollback steps. |
| Old cleanup failure (service/registry/firewall/Run) | New install remains usable but report residual; retry idempotently; ensure no two services. |
| VDD/helper state missing or in use | Default keeps legacy VDD/helper untouched; optional migration fail closed if device/job cannot be quiesced/removed. |
| Crash between stop, copy, service switch and cleanup | Installer state marker/backup allows resume or rollback; never lose config; old state preserved until new verified. |
| Linux old updater relaunch path missing | Keep `/usr/bin/airhand` compatibility alias during window or bridge release; test old→new relaunch. |
| dpkg old package remains / prerm stops wrong process | Transition metadata + dual-path stop; test dpkg upgrade/removal; no duplicate host. |
| Disk full/read-only/permission failure | Abort before deleting old state; preserve config/backups; rollback. |
| Uninstall deletes user data or fails to clean legacy identifiers | Uninstall tests cover default/config deletion choices, legacy VDD/helper, both old/new registry/service/firewall/paths. |

### 6.9 Validation tests and evidence

Required evidence on the implementation fingerprint (not run for this accepted design):

- Windows VM upgrade matrix: legacy AllUsers and CurrentUser installs, clean
  install, upgrade with/without VDD, running vs stopped service, autostart
  synchronized, config/DPAPI fixed code preserved, old service/registry/Run/
  firewall removed, no side-by-side host, uninstall cleanup, rollback to old
  installer. Include crash/abort injection and locked-file failure. Check
  registry/service/firewall/event log and installer logs.
- Linux package matrix: install new package over old, old package removal,
  config preserved, `/usr/bin/airhand` compatibility/relaunch, desktop/autostart
  update, FUSE cleanup, `prerm` stop behavior, rollback to old package.
- macOS: update/replace bundle, login item/TCC behavior, bundle ID/cache/
  helper detection, uninstall cleanup, optional helper migration/rollback in a
  test service/VM. Attach `codesign`/`plutil`/installation logs.
- Runtime/unit tests: single-instance names, thread/test names, device names,
  `TERM_PROGRAM`, FUSE path, helper.rs script tests, winsvc service name/path
  helpers; identity single-source checker and rename-readiness preflight with
  explicit allowlist for retained legacy identifiers (VDD instance/record,
  AWDL helper label if deferred, wire-frozen strings).
- Artifact inspection: Windows NSIS metadata/registry/service, Linux deb
  metadata/binary path, macOS app/Info.plist/helper; assert 0 unexpected legacy
  literals outside the recorded allowlist.

### 6.10 Accepted decisions (2026-12-26)

Accepted by `M2-decision-record.md` D4; the 2026-12-27 rename gate executed
process-local thread/test-only renames and retained persisted OS identifiers
legacy. Allowlist/upgrade evidence and final CI remain M2-06/M2-07.

- Accepted D4 keeps persisted OS identifiers legacy during M2: Windows
  service/registry/VDD, macOS helper/device names, FUSE/install paths,
  single-instance/DPAPI. Only process-local thread names and test-only strings
  are renamed; `TERM_PROGRAM`/UI/log text follow the process/display naming
  rule.
- Windows VDD instance/record/settings path and macOS AWDL helper label/paths
  are retained legacy through M2 (no device reinstall/admin prompt in M2);
  detailed migration procedures below remain optional follow-ups.
- Runtime device product names (`Airhand Microphone/Camera/Screen`, PipeWire
  labels) remain legacy through M2; downstream device reselection is not
  required in M2.
- Windows/Linux installer and package transitions are deferred with the
  retained legacy identifiers; display/UI text updates follow product rename.
- Uninstall cleanup must recognize legacy identifiers; avoid orphaned OS state.
- Classification/allowlist: freeze ALPN `airhand/1`, `airhand-direct/1`,
  Noise/pairing/PAKE/secure-channel labels and persisted DPAPI entropy; put
  every retained legacy OS identifier on the single-source allowlist and add
  tests.

## 7. Consolidated decisions (ACCEPTED 2026-12-26)

All six decisions below were **accepted on 2026-12-26** and recorded in
`docs/prd/M2-decision-record.md` (D1-D6). The 2026-12-27 rename gate executed
the active changes with the D1/D4 legacy exceptions shown; final CI, platform
migration and release evidence remain tracked by the affected M2 issues and
are not claimed complete here.

| ID | Decision (accepted option) | Affected section / M2 issue | Blocks | Status |
|---|---|---|---|---|
| D-MIG-1 | Server DB filename, migration, conflict/archive policy and deployment/volume policy | Section 2; M2-06, M2-07 | DB migration tests/rollout | **ACCEPTED (option A / D2):** default `rete.db`, one-time migration from `airhand.db`, `RETE_DB` primary + `AIRHAND_DB` one-major fallback, conflict fail-closed; implemented 2026-12-27, final evidence pending M2-07/M2-11 |
| D-MIG-2 | Audit/grant target paths (system/user), migration timing, conflict policy, legacy retention and Windows ACL ownership | Section 3; M2-06, M2-07 | Audit/grants migration and fail-closed evidence | **ACCEPTED (option A / D3):** default `rete` paths, one-time migration preserving hash chain/grants/permissions, conflict fail-closed; implemented 2026-12-27, final evidence pending M2-07/M2-11 |
| D-MIG-3 | Base update asset template/profile IDs, manifest naming and whether a profile field/per-profile manifest is added, channel policy, format/domain change and legacy window | Section 4; M2-06, M2-09 | Release pipeline and update validation | **ACCEPTED (option A / D6):** profile-qualified canonical template + `full` legacy alias for one major; after gate Rete profile-qualified assets + legacy-compatible assets for one major; baseline compatibility kept; Rete assets + legacy aliases executed 2026-12-27, release evidence pending M2-09/M2-11 |
| D-MIG-4 | Bundle/application ID scheme (keep legacy, Rete IDs or dual-track), store/account/signing plan, `data_path`, App Group, URL scheme/alias and migration method | Section 5; M2-06, M2-07, M2-08, M2-10 | Platform packaging, data migration and store continuity | **ACCEPTED (option A / D1):** keep `app.airhand.*`, App Group `group.app.airhand.ios`, URL scheme `airhand` and existing containers through M2; P4/P5 ownership policies; legacy IDs/containers retained after 2026-12-27 gate; trademark/store user-directed deferral (not clearance), verification pending M2-07 |
| D-MIG-5 | Windows service/install/registry/binary names and installer transition; Linux package/binary transition; macOS app path/helper choices; VDD/helper deferral; device names and uninstall policy | Section 6; M2-06, M2-07, M2-08 | Installer/uninstaller migrations and artifact checks | **ACCEPTED (option C conservative / D4):** freeze wire/persisted compatibility strings, rename process-local/test-only names, process-local/test-only renamed 2026-12-27; persisted OS identifiers retained legacy, allowlist/evidence pending M2-06/M2-07 |
| D-MIG-6 | Explicit frozen versus rename classification for all internal identifiers and allowlist for retained legacy OS identifiers | Sections 3.8, 6.10; appendix E; M2-preconditions 2.4 | Single-source checker allowlist and rename gate | **ACCEPTED (option C / D4):** frozen ALPN/Noise/pairing/PAKE/secure labels/DPAPI; process-local/test-only rename; persisted OS identifiers legacy during M2; process-local/test-only renamed 2026-12-27; allowlist/evidence pending M2-06/M2-07 |

## 8. References

- `docs/prd/PRD-rest-categories.md`: appendix E (lines 17-35), appendix F
  (37-62), chapter 18 T29 (98), chapter 20 (100-119).
- `docs/prd/PRD-1-module-foundation.md`: section 0 item 1 (G1 rename gate and
  wire-string freeze), section 6 signing domains, appendix E references.
- `docs/prd/PRD-3-policy-entitlement.md`: section 11 (audit storage and
  fail-closed), section 16 (M2 gate), format freeze table (audit record/path).
- `docs/prd/M2-preconditions.md`: sections 2.1-2.6 (accepted decisions),
  4-6 (single-source map, ordering, evidence), 7 (factual gaps).
- `docs/prd/M2-decision-record.md`: accepted decision record (2026-12-26,
  D1-D7, P1-P13; implementation status updated 2026-12-27).
- `docs/prd/M2-06-rename-gate-report.md`: 2026-12-27 rename-gate row-by-row
  execution report, legacy allowlist and CI placeholder.
- `docs/prd/M2-issues.md`: M2-03, M2-05, M2-06, M2-07, M2-08, M2-09, M2-11;
  sections 2 and 5.
- `docs/prd/M2-issue-map.md`: section 5 user-decision table.
- `docs/prd/M4-entitlement-design.md`: white-label update trust and asset
  template contract.
- `scripts/ci/check_rename_readiness.py`, `scripts/ci/check_identity_single_source.py`:
  preflight scanners (not CI gates at this baseline).
