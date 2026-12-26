# Server SQLite database migration

Status: the default database filename is `rete.db` next to the resolved
certificate path. Existing installations using the legacy sibling
`airhand.db` are migrated once automatically at startup when no database
override is set. `RETE_DB` is the primary path override; `AIRHAND_DB` remains
a legacy fallback when `RETE_DB` is unset or blank.

Server configuration environment variables use the new `RETE_*` names as the
primary spelling (`RETE_CERT`, `RETE_KEY`, `RETE_LISTEN`, `RETE_CERT_NAMES`,
`RETE_MAX_SESSIONS`, `RETE_MAX_CONNS_PER_IP`, `RETE_NEW_CODES_PER_IP`,
`RETE_CONNECTS_PER_MINUTE`, `RETE_MAX_FILE_SIZE`); the legacy `AIRHAND_*`
names remain readable as fallback for one major version. The Dockerfile sets
the new `RETE_CERT` and `RETE_KEY` paths.

The helper lives in `server/src/db_migrate.rs`. It migrates a legacy SQLite
database to a new path while preserving the server key (`meta.server_key`), the
fixed-code and retired-code tables, every other table, and `PRAGMA user_version`.
It never deletes the legacy database; after success the legacy file is renamed
to `.migrated-backup` and kept as a rollback backup.

## Path resolution and automatic startup migration

Startup resolves the database path in this order:

1. non-empty `RETE_DB` (exact path);
2. non-empty `AIRHAND_DB` (legacy override, exact path);
3. `<certificate directory>/rete.db`.

Whitespace-only values are ignored. An explicit `RETE_DB` or `AIRHAND_DB`
override is used verbatim and disables automatic sibling migration: the
operator owns that exact path.

When neither override is set and no explicit migrate-from environment hook is
set, startup inspects `<certificate directory>/airhand.db` (legacy) and
`<certificate directory>/rete.db` (target):

| Legacy `airhand.db` | Target `rete.db` | Startup behavior |
|---|---|---|
| absent | absent | fresh install: startup continues normally and the server creates `rete.db` |
| present | absent | automatic one-time migration; legacy and sidecars are archived to `.migrated-backup`, then startup continues on `rete.db` |
| absent | present | target already present (normal rerun or migrated install): open it normally |
| present | present | fail closed before modifying either file; startup exits non-zero naming both paths and the remediation |

Automatic migration reuses the verified snapshot/backup implementation described
below, so committed WAL content is preserved and a failure (corrupt source, WAL
read failure, backup collision, disk error, etc.) aborts startup instead of
silently continuing with a fresh empty database. A fresh install with neither
file does not fail: the migration step reports `Nothing` and the server creates
`rete.db` normally.

### Conflict remediation

If both `airhand.db` and `rete.db` exist, the server refuses to guess and exits
with an error naming both paths. To resolve:

1. Stop the server and back up the whole `data/` directory.
2. Decide which database is current (compare `meta.server_key`, fixed/retired
   code contents, timestamps, and the `.migrated-backup` archive). Do not merge
   or overwrite blindly.
3. If `rete.db` is current, move or remove the legacy `airhand.db` set
   (`airhand.db`, `airhand.db-wal`, `airhand.db-shm`) and restart.
4. If the legacy database is current and `rete.db` is stale or empty, move or
   remove `rete.db` and its `-wal` / `-shm` sidecars, then restart so the
   automatic migration runs.
5. Never run two server processes against the same data directory.

A crash between target publication and legacy archive can also leave both files
present; verify the target and archive the legacy files manually as above. No
data is lost because the target snapshot is complete before publication.

## Semantics

Given `<LEGACY>` and `<TARGET>`:

| Legacy | Target | Result |
|---|---|---|
| absent | absent | `Nothing`: no files or directories are created |
| present | absent | `Migrated`: snapshot, verify, publish the target, then move legacy to backup |
| absent | present | `AlreadyMigrated`: no-op, making an ordinary rerun idempotent |
| present | present | error (fail closed): neither file is touched |

The CLI accepts `Nothing` as a successful no-op. The startup environment hook
treats `Nothing` as an error by default (see below) so a misconfigured or
missing legacy path cannot silently start with an empty database. Automatic
sibling migration treats `Nothing` as a fresh install.

During `Migrated` the helper:

1. Refuses to proceed if `<LEGACY>.migrated-backup` (or its `-wal` / `-shm`
   sidecars) already exists, or if the target is absent but a stale
   `<TARGET>-wal` / `<TARGET>-shm` sidecar exists.
2. Opens the legacy database without `SQLITE_OPEN_CREATE`, so a racing deletion
   cannot silently produce an empty source. The legacy path is resolved to an
   absolute path before opening, so a filename beginning with `file:` is not
   interpreted as a SQLite URI.
3. Uses SQLite's online backup API (`rusqlite` feature `backup`) to copy a
   consistent snapshot into a hidden temporary file next to the target. The
   snapshot includes committed rows that are still only in the legacy `-wal`.
   This reads the legacy database through SQLite, so a crashed WAL/SHM pair is
   recovered safely rather than copied as raw files.
4. Verifies `PRAGMA integrity_check`, compares `sqlite_master` schema objects
   and `PRAGMA user_version` against the source, preserves Unix file mode, and
   fsyncs the temporary file.
5. Checks again that the target and its sidecars are still absent, then renames
   the temporary file into place atomically. The temporary file is removed on
   any failure before publication.
6. Only after the target is durable, renames the legacy database and any
   remaining `-wal` / `-shm` sidecars to
   `<LEGACY>.migrated-backup`, `<LEGACY>.migrated-backup-wal`, and
   `<LEGACY>.migrated-backup-shm`. If a rename fails, earlier legacy renames
   are rolled back so the original files remain together. When that rollback
   succeeds, the already-published target and its sidecars are removed too, so
   a retry starts from the original state instead of seeing both files. If the
   legacy rollback itself fails, the target is left in place and the error
   reports both states.

## Usage

Stop the server before migrating. There is no cross-process lock; running a
migration while a server is writing to the legacy database can race with the
legacy rename.

### Automatic sibling migration (default)

With no `RETE_DB`/`AIRHAND_DB` override and no explicit migrate-from hook,
just start the new server on the existing data directory:

```bash
rete-server
```

If `data/airhand.db` exists and `data/rete.db` does not, the server verifies
and migrates it once, keeps `data/airhand.db.migrated-backup`, and starts on
`data/rete.db`. Later starts see only `rete.db` and open it normally. Fresh
installations with neither file simply create `rete.db`.

For Docker, back up `data/` and run the normal upgrade (`docker compose pull &&
docker compose up -d`). To keep an explicit legacy path instead, set
`RETE_DB=/data/airhand.db` (or the legacy fallback `AIRHAND_DB`) to bypass
automatic migration.

### Explicit CLI mode

```bash
rete-server --migrate-db /data/airhand.db /data/rete.db
```

With Docker (the distroless image has no shell, but accepts arguments directly;
the root `docker-compose.yml` service is still named `airhand`):

```bash
docker compose run --rm airhand --migrate-db /data/airhand.db /data/rete.db
```

The image entrypoint is `rete-server` (package `rete-server`).

The command prints one line describing the outcome. It exits successfully for
`Migrated`, `AlreadyMigrated`, and `Nothing` (both files absent is accepted
because the CLI mode is explicit), and exits non-zero on conflicts or errors.
It does not touch TLS files, bind a socket, or start the broker.

### Startup environment hook

Set `RETE_DB_MIGRATE_FROM` (primary; legacy alias `AIRHAND_DB_MIGRATE_FROM`)
to the legacy path. Before opening the database (and before certificate
generation or listening), the server migrates it into the configured database
path (`RETE_DB`, then `AIRHAND_DB`, or the default `<cert dir>/rete.db`):

```bash
RETE_DB_MIGRATE_FROM=/data/airhand.db \
RETE_DB=/data/rete.db \
  rete-server
```

The legacy `AIRHAND_DB_MIGRATE_FROM` variable continues to work as a fallback
when `RETE_DB_MIGRATE_FROM` is unset or blank:

```bash
AIRHAND_DB_MIGRATE_FROM=/data/airhand.db \
AIRHAND_DB=/data/rete.db \
  rete-server
```

An explicit migrate-from hook takes precedence over automatic sibling
migration, even when no DB override is set: only the hook's selected legacy
path is migrated into the resolved target path. If the hook is unset or blank
and no DB override is set, the automatic sibling migration handles the default
paths.

If the migration fails (for example both files exist), the server does not
start, so it never silently creates a fresh empty database in place of old
bindings. Leaving the variable set is safe: after a successful migration the
legacy path is gone and subsequent starts report `AlreadyMigrated`.

If `RETE_DB_MIGRATE_FROM` (or its legacy alias) is set but **both** the legacy
path and the target path are missing, startup fails closed instead of
continuing with an empty database. This catches typoed paths and unmounted
volumes. Two cases still succeed without extra configuration:

- the legacy database exists (normal migration), or
- the target database already exists and the legacy path is absent
  (`AlreadyMigrated`, the normal rerun state).

For a genuinely new installation that intentionally uses a migrate-from hook
with no legacy file, opt in explicitly with `RETE_DB_MIGRATE_ALLOW_EMPTY=1`
(legacy alias `AIRHAND_DB_MIGRATE_ALLOW_EMPTY=1`):

```bash
RETE_DB_MIGRATE_ALLOW_EMPTY=1 \
RETE_DB_MIGRATE_FROM=/data/airhand.db \
RETE_DB=/data/rete.db \
  rete-server
```

The allow-empty variable only opts into `Nothing` when both paths are absent;
it does not relax conflict errors or other failures. When both the new and
legacy variables are set, the new `RETE_DB_MIGRATE_*` variable takes precedence
unless it is blank.

## Rollback

If the new server or operating system needs to return to the legacy database:

1. Stop the server.
2. Remove `<TARGET>` and its `<TARGET>-wal` / `<TARGET>-shm` sidecars.
3. Move `<LEGACY>.migrated-backup` back to `<LEGACY>`, and move
   `.migrated-backup-wal` / `.migrated-backup-shm` back to `-wal` / `-shm` if
   they exist.
4. Start the old server. The backup is an ordinary SQLite database with the
   original schema version and data; no downgrade step is required unless the
   migration gate itself changed the schema. Old servers look for `airhand.db`
   by default, so leaving only `rete.db` in place would make them create a
   fresh empty `airhand.db`.

## Limitations

- The caller must stop the server. Concurrent writers are not locked out.
- The atomic publication window protects against partial writes but a crash
  between step 5 and step 6 can leave both `<LEGACY>` and `<TARGET>` present.
  The next run fails closed; verify the target, then move or remove the legacy
  files. No data is lost because the target snapshot is complete first.
- A failed legacy move removes the new target only when all legacy renames were
  rolled back. If the legacy rollback itself fails, both sets of files remain
  for manual recovery.
- The legacy backup is never deleted automatically. Operators can remove it
  after verifying the target in production.
- The helper preserves the SQLite file as-is (same schema `user_version`); it
  does not perform any schema upgrade itself. Schema upgrades still happen when
  the server opens the migrated database.
- Only the main database file and its `-wal` / `-shm` sidecars are handled.
  SQLite rollback-journal `-journal` files on the legacy path are not moved;
  the one-time tool is expected to run with the server stopped cleanly.
