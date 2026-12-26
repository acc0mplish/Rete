# Server SQLite database migration helper

Status: pre-rename helper for the M2 database filename decision. The default
database filename and existing environment variables are unchanged: the server
still uses `airhand.db` and `AIRHAND_DB` unless one of the opt-in hooks below is
used.

The helper lives in `server/src/db_migrate.rs`. It migrates a legacy SQLite
database to a new path while preserving the server key (`meta.server_key`), the
fixed-code and retired-code tables, every other table, and `PRAGMA user_version`.
It never deletes the legacy database; after success the legacy file is renamed
to `.migrated-backup` and kept as a rollback backup.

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
missing legacy path cannot silently start with an empty database.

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

### Explicit CLI mode

```bash
airhand-server --migrate-db /data/airhand.db /data/rete.db
```

With Docker (the distroless image has no shell, but accepts arguments directly):

```bash
docker compose run --rm airhand --migrate-db /data/airhand.db /data/rete.db
```

The command prints one line describing the outcome. It exits successfully for
`Migrated`, `AlreadyMigrated`, and `Nothing` (both files absent is accepted
because the CLI mode is explicit), and exits non-zero on conflicts or errors.
It does not touch TLS files, bind a socket, or start the broker.

### Startup environment hook

Set `AIRHAND_DB_MIGRATE_FROM` to the legacy path. Before opening the database
(and before certificate generation or listening), the server migrates it into
the configured database path (`AIRHAND_DB`, or the default path when unset):

```bash
AIRHAND_DB_MIGRATE_FROM=/data/airhand.db \
AIRHAND_DB=/data/rete.db \
  airhand-server
```

If `AIRHAND_DB_MIGRATE_FROM` is unset or blank, startup behaves exactly as
before. If the migration fails (for example both files exist), the server does
not start, so it never silently creates a fresh empty database in place of old
bindings. Leaving the variable set is safe: after a successful migration the
legacy path is gone and subsequent starts report `AlreadyMigrated`.

If `AIRHAND_DB_MIGRATE_FROM` is set but **both** the legacy path and the target
path are missing, startup fails closed instead of continuing with an empty
database. This catches typoed paths and unmounted volumes. Two cases still
succeed without extra configuration:

- the legacy database exists (normal migration), or
- the target database already exists and the legacy path is absent
  (`AlreadyMigrated`, the normal rerun state).

For a genuinely new installation that intentionally uses
`AIRHAND_DB_MIGRATE_FROM` with no legacy file, opt in explicitly:

```bash
AIRHAND_DB_MIGRATE_ALLOW_EMPTY=1 \
AIRHAND_DB_MIGRATE_FROM=/data/airhand.db \
AIRHAND_DB=/data/rete.db \
  airhand-server
```

`AIRHAND_DB_MIGRATE_ALLOW_EMPTY` only opts into `Nothing` when both paths are
absent; it does not relax conflict errors or other failures.

## Future rename gate

When the user decision changes the default filename (for example to `rete.db`):

1. Configure the new default target path (and any future `RETE_*` environment
   variable aliases) at the point where `main` computes `db_path`.
2. Call `db_migrate::migrate` (or `db_migrate::migrate_startup` when applying
   the fail-closed startup policy) from the legacy path to that target before
   `broker::Broker::new` opens the database. Upgrades migrate once; conflicting
   installations fail closed before listening. Fresh installations without a
   legacy file get `Nothing` and continue normally; if the environment hook is
   still set, use `AIRHAND_DB_MIGRATE_ALLOW_EMPTY=1` to opt into that case.
3. Keep the `AIRHAND_DB` override working as before; `AIRHAND_DB_MIGRATE_FROM`
   can remain as an explicit operator override or be replaced by the new default
   wiring.
4. Update `docs/deploy.md` and `docker-compose.yml` only in the rename gate PR.

## Rollback

If the new server or operating system needs to return to the legacy database:

1. Stop the server.
2. Remove `<TARGET>` and its `<TARGET>-wal` / `<TARGET>-shm` sidecars.
3. Move `<LEGACY>.migrated-backup` back to `<LEGACY>`, and move
   `.migrated-backup-wal` / `.migrated-backup-shm` back to `-wal` / `-shm` if
   they exist.
4. Start the old server. The backup is an ordinary SQLite database with the
   original schema version and data; no downgrade step is required unless the
   migration gate itself changed the schema.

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
