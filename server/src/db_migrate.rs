//! Safe one-time migration of the server's SQLite control-code database.
//!
//! The default database filename is `rete.db` next to the resolved certificate
//! path. This module resolves the startup database plan and implements the
//! migration primitive and explicit hooks:
//!
//! * [`resolve_startup_db`] applies the path precedence (non-empty `RETE_DB`,
//!   then non-empty `AIRHAND_DB`, then `<cert dir>/rete.db`) and decides
//!   whether an automatic or explicit migration applies. It is pure over an
//!   environment closure so tests do not mutate process globals.
//! * [`StartupDbPlan::prepare`] runs the selected migration. When neither
//!   database override nor explicit migrate-from hook is set, the default
//!   sibling migration migrates `<cert dir>/airhand.db` once into
//!   `<cert dir>/rete.db`. A fresh install with neither file continues without
//!   error and creates `rete.db` normally; a failure (including both files
//!   existing) aborts startup.
//! * [`migrate`] migrates `legacy` to `target` only when `target` is absent and
//!   `legacy` exists, and fails closed when both exist or either path is in an
//!   ambiguous state.
//! * `airhand-server --migrate-db <LEGACY> <TARGET>` runs only the migration
//!   and exits (see [`parse_cli`]).
//! * `RETE_DB_MIGRATE_FROM=<LEGACY>` (legacy alias `AIRHAND_DB_MIGRATE_FROM`)
//!   runs an explicit migration at startup into the configured database path
//!   before the broker opens it. Startup fails closed when the legacy database
//!   is missing and the target does not exist yet, unless
//!   `RETE_DB_MIGRATE_ALLOW_EMPTY=1` (legacy alias
//!   `AIRHAND_DB_MIGRATE_ALLOW_EMPTY`) opts into starting with a fresh empty
//!   database.
//!
//! The migration uses SQLite's online backup API to build a consistent snapshot
//! in a hidden temporary file next to the target (including committed WAL
//! contents), verifies integrity/schema/`user_version`, fsyncs, and renames the
//! snapshot into place. Only after the target is durable is the legacy database
//! renamed to `<legacy>.migrated-backup` (along with any remaining `-wal` /
//! `-shm` sidecars), which keeps a rollback copy and makes an ordinary rerun an
//! idempotent no-op. If moving legacy files fails and the legacy rollback
//! succeeds, the published target and its sidecars are removed so a retry sees
//! the original state. Operational details and rollback steps are documented in
//! `server/DB_MIGRATION.md`.

use anyhow::{Context, Result, bail};
use rusqlite::{Connection, OpenFlags};
use std::ffi::{OsStr, OsString};
#[cfg(unix)]
use std::fs::File;
use std::fs::{self, OpenOptions};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Default database filename next to the resolved certificate path.
pub const DEFAULT_DB_FILENAME: &str = "rete.db";
/// Legacy default database filename migrated once when no override is set.
pub const LEGACY_DB_FILENAME: &str = "airhand.db";
/// Primary database path override.
pub const RETE_DB_ENV: &str = "RETE_DB";
/// Legacy database path override, used when `RETE_DB` is unset or blank.
pub const AIRHAND_DB_ENV: &str = "AIRHAND_DB";
/// Primary environment variable that opts into a one-time startup migration.
pub const RETE_MIGRATE_FROM_ENV: &str = "RETE_DB_MIGRATE_FROM";
/// Legacy alias of [`RETE_MIGRATE_FROM_ENV`].
pub const MIGRATE_FROM_ENV: &str = "AIRHAND_DB_MIGRATE_FROM";
/// Primary explicit opt-in (`=1`) allowing a startup migration whose legacy
/// and target databases are both absent to continue with a fresh empty
/// database.
pub const RETE_ALLOW_EMPTY_ENV: &str = "RETE_DB_MIGRATE_ALLOW_EMPTY";
/// Legacy alias of [`RETE_ALLOW_EMPTY_ENV`].
pub const ALLOW_EMPTY_ENV: &str = "AIRHAND_DB_MIGRATE_ALLOW_EMPTY";
/// Explicit CLI mode: `airhand-server --migrate-db <LEGACY> <TARGET>`.
pub const CLI_FLAG: &str = "--migrate-db";
/// Suffix added to the legacy path after a successful migration.
const BACKUP_SUFFIX: &str = ".migrated-backup";

/// Migration selected for startup by [`resolve_startup_db`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StartupMigration {
    /// No database override and no explicit migrate-from hook: run the
    /// one-time sibling migration from `legacy` into the resolved target path.
    AutoSibling { legacy: PathBuf },
    /// Explicit `RETE_DB_MIGRATE_FROM` / `AIRHAND_DB_MIGRATE_FROM` hook.
    Explicit { legacy: PathBuf, allow_empty: bool },
    /// Open the resolved path directly without migration.
    None,
}

/// Database path and startup migration decision resolved from the environment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupDbPlan {
    pub path: PathBuf,
    pub migration: StartupMigration,
}

/// Outcome of executing a [`StartupDbPlan`] migration decision.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartupMigrationRun {
    pub legacy: PathBuf,
    pub outcome: Outcome,
}

impl StartupDbPlan {
    /// Execute the migration part of this plan before the server opens [`Self::path`].
    ///
    /// Automatic sibling migration treats two absent files as a fresh install
    /// (`Outcome::Nothing`), while every failure (including both files present
    /// or a corrupt legacy database) is returned as an error so startup fails
    /// closed. Explicit migrate-from hooks preserve [`migrate_startup`]'s
    /// missing-legacy policy.
    pub fn prepare(&self) -> Result<Option<StartupMigrationRun>> {
        match &self.migration {
            StartupMigration::AutoSibling { legacy } => {
                let outcome = migrate(legacy, &self.path).with_context(|| {
                    format!(
                        "can't migrate control code database from {} to {}",
                        legacy.display(),
                        self.path.display()
                    )
                })?;
                Ok(Some(StartupMigrationRun {
                    legacy: legacy.clone(),
                    outcome,
                }))
            }
            StartupMigration::Explicit {
                legacy,
                allow_empty,
            } => {
                let outcome =
                    migrate_startup(legacy, &self.path, *allow_empty).with_context(|| {
                        format!(
                            "can't migrate control code database from {} to {}",
                            legacy.display(),
                            self.path.display()
                        )
                    })?;
                Ok(Some(StartupMigrationRun {
                    legacy: legacy.clone(),
                    outcome,
                }))
            }
            StartupMigration::None => Ok(None),
        }
    }
}

fn non_blank(value: Option<String>) -> Option<String> {
    value.filter(|value| !value.trim().is_empty())
}

fn sibling_path(cert_path: &Path, filename: &str) -> PathBuf {
    cert_path
        .parent()
        .map(|dir| dir.join(filename))
        .unwrap_or_else(|| PathBuf::from(filename))
}

/// Resolve the database path and one-time startup migration behavior.
///
/// Resolution precedence is non-empty `RETE_DB`, non-empty `AIRHAND_DB`, then
/// `<certificate directory>/rete.db`. Blank environment values are ignored and
/// explicit overrides are exact paths: when either override is set, automatic
/// sibling migration is skipped. Without an override, an explicit
/// `RETE_DB_MIGRATE_FROM` / `AIRHAND_DB_MIGRATE_FROM` hook takes precedence
/// over automatic sibling migration so the operator-selected source is the
/// only one migrated.
pub fn resolve_startup_db<F>(cert_path: &Path, env: F) -> StartupDbPlan
where
    F: Fn(&str) -> Option<String>,
{
    let rete = non_blank(env(RETE_DB_ENV));
    let airhand = non_blank(env(AIRHAND_DB_ENV));
    let explicit_override = rete.is_some() || airhand.is_some();
    let path = match rete {
        Some(value) => PathBuf::from(value),
        None => match airhand {
            Some(value) => PathBuf::from(value),
            None => sibling_path(cert_path, DEFAULT_DB_FILENAME),
        },
    };
    let migration = if let Some(legacy) = resolve_migrate_from(&env) {
        StartupMigration::Explicit {
            legacy,
            allow_empty: resolve_allow_empty(&env),
        }
    } else if !explicit_override {
        StartupMigration::AutoSibling {
            legacy: sibling_path(cert_path, LEGACY_DB_FILENAME),
        }
    } else {
        StartupMigration::None
    };
    StartupDbPlan { path, migration }
}

/// Resolve the explicit migrate-from hook (`RETE_DB_MIGRATE_FROM` first, then
/// legacy `AIRHAND_DB_MIGRATE_FROM`). Blank values fall through.
pub fn resolve_migrate_from<F>(env: &F) -> Option<PathBuf>
where
    F: Fn(&str) -> Option<String>,
{
    let value = non_blank(env(RETE_MIGRATE_FROM_ENV));
    if let Some(path) = parse_migrate_from(value.as_deref()) {
        return Some(path);
    }
    parse_migrate_from(env(MIGRATE_FROM_ENV).as_deref())
}

/// Resolve the allow-empty opt-in (`RETE_DB_MIGRATE_ALLOW_EMPTY` first, then
/// legacy `AIRHAND_DB_MIGRATE_ALLOW_EMPTY`). Only `1` opts in.
pub fn resolve_allow_empty<F>(env: &F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(value) = non_blank(env(RETE_ALLOW_EMPTY_ENV)) {
        parse_allow_empty(Some(&value))
    } else {
        parse_allow_empty(env(ALLOW_EMPTY_ENV).as_deref())
    }
}

/// Result of a migration request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    /// The target was published from the legacy database; the legacy files were
    /// renamed to `backup` (and `backup-wal` / `backup-shm` when present).
    Migrated { backup: PathBuf },
    /// The target exists and the legacy path does not: a rerun or an already
    /// migrated installation. Nothing was touched.
    AlreadyMigrated,
    /// Neither the target nor the legacy database exists: nothing to migrate.
    Nothing,
}

/// Human-readable description of an [`Outcome`] for logs and CLI output.
pub fn describe(outcome: &Outcome, legacy: &Path, target: &Path) -> String {
    match outcome {
        Outcome::Migrated { backup } => format!(
            "migrated SQLite database {} -> {} (legacy kept as {})",
            legacy.display(),
            target.display(),
            backup.display()
        ),
        Outcome::AlreadyMigrated => format!(
            "target database {} already exists and legacy {} is absent; nothing to migrate",
            target.display(),
            legacy.display()
        ),
        Outcome::Nothing => format!(
            "neither legacy database {} nor target database {} exists; nothing to migrate",
            legacy.display(),
            target.display()
        ),
    }
}

/// Parse the CLI arguments (without argv[0]).
///
/// Returns `Ok(None)` when the first argument is not [`CLI_FLAG`], preserving
/// the server's existing behavior of ignoring unrelated arguments.
pub fn parse_cli(args: &[OsString]) -> Result<Option<(PathBuf, PathBuf)>> {
    if args.first().map(OsString::as_os_str) != Some(OsStr::new(CLI_FLAG)) {
        return Ok(None);
    }
    match args {
        [_, legacy, target] => Ok(Some((PathBuf::from(legacy), PathBuf::from(target)))),
        _ => bail!("usage: airhand-server {CLI_FLAG} <LEGACY> <TARGET>"),
    }
}

/// Parse the value of [`MIGRATE_FROM_ENV`]: blank or unset means disabled.
pub fn parse_migrate_from(value: Option<&str>) -> Option<PathBuf> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// Parse the value of [`ALLOW_EMPTY_ENV`]: only `1` opts in.
pub fn parse_allow_empty(value: Option<&str>) -> bool {
    value.map(str::trim) == Some("1")
}

/// Apply the startup environment hook's fail-closed policy around [`migrate`].
///
/// A configured legacy path that is missing while the target is also missing
/// produces [`Outcome::Nothing`] from [`migrate`]; for the startup hook that is
/// almost always a typo or an unmounted volume, and silently starting with a
/// fresh empty database would lose access to existing bindings. Fail closed
/// unless `allow_empty` is set, or the target already exists
/// ([`Outcome::AlreadyMigrated`]).
pub fn migrate_startup(legacy: &Path, target: &Path, allow_empty: bool) -> Result<Outcome> {
    let outcome = migrate(legacy, target)?;
    if outcome == Outcome::Nothing && !allow_empty {
        bail!(
            "legacy database {} is missing and target database {} does not exist; \
             refusing to start with a fresh empty database \
             (set {RETE_ALLOW_EMPTY_ENV}=1 or legacy alias {ALLOW_EMPTY_ENV}=1 \
             to allow an empty database)",
            legacy.display(),
            target.display()
        );
    }
    Ok(outcome)
}

/// Migrate the SQLite database at `legacy` to `target`.
///
/// * Target absent and legacy present: snapshot, verify, and publish the target
///   atomically, then rename the legacy file and sidecars to backup names.
/// * Target present and legacy absent: [`Outcome::AlreadyMigrated`].
/// * Both absent: [`Outcome::Nothing`] (never creates an empty database).
/// * Both present: error, touching neither.
///
/// If publishing the target succeeded but moving the legacy files to backup
/// fails after legacy rollback restored them, the published target and its
/// sidecars are removed so a retry sees the original state.
///
/// The caller must stop the server before running a migration; there is no
/// cross-process lock protecting the legacy file against concurrent writers.
pub fn migrate(legacy: &Path, target: &Path) -> Result<Outcome> {
    migrate_with(legacy, target, move_legacy_to_backup)
}

fn migrate_with<F>(legacy: &Path, target: &Path, move_legacy: F) -> Result<Outcome>
where
    F: FnOnce(&Path, &Path) -> std::result::Result<(), MoveLegacyError>,
{
    if legacy == target {
        bail!(
            "legacy and target database paths are identical: {}",
            legacy.display()
        );
    }
    let legacy_exists = entry_exists(legacy)?;
    let target_exists = entry_exists(target)?;
    match (legacy_exists, target_exists) {
        (true, true) => bail!(
            "both legacy database {} and target database {} exist; refusing to guess \
             (verify which one is current, then move or remove the other)",
            legacy.display(),
            target.display()
        ),
        (false, true) => return Ok(Outcome::AlreadyMigrated),
        (false, false) => return Ok(Outcome::Nothing),
        (true, false) => {}
    }

    let metadata = fs::metadata(legacy)
        .with_context(|| format!("can't inspect legacy database {}", legacy.display()))?;
    if !metadata.is_file() {
        bail!(
            "legacy database path {} is not a regular file",
            legacy.display()
        );
    }

    let backup = with_suffix(legacy, BACKUP_SUFFIX);
    let backup_wal = with_suffix(&backup, "-wal");
    let backup_shm = with_suffix(&backup, "-shm");
    let target_wal = with_suffix(target, "-wal");
    let target_shm = with_suffix(target, "-shm");
    if [backup.as_path(), backup_wal.as_path(), backup_shm.as_path()].contains(&target) {
        bail!(
            "target database {} collides with the legacy backup path",
            target.display()
        );
    }
    for (path, what) in [
        (&backup, "backup"),
        (&backup_wal, "WAL backup"),
        (&backup_shm, "SHM backup"),
    ] {
        if entry_exists(path)? {
            bail!("refusing to overwrite existing {what} {}", path.display());
        }
    }
    for (path, what) in [(&target_wal, "WAL"), (&target_shm, "SHM")] {
        if entry_exists(path)? {
            bail!(
                "target database {} is absent but its {what} sidecar {} exists; \
                 check for a running server and move it aside first",
                target.display(),
                path.display()
            );
        }
    }

    let parent = parent_dir(target);
    if let Some(dir) = target.parent().filter(|dir| !dir.as_os_str().is_empty()) {
        fs::create_dir_all(dir)
            .with_context(|| format!("can't create target directory {}", dir.display()))?;
    }

    let temp = temp_path(target);
    if entry_exists(&temp)? {
        bail!("temporary migration path {} already exists", temp.display());
    }
    let mut temp_guard = TempGuard::new(temp.clone());

    {
        let source = open_source(legacy)?;
        source.backup("main", &temp, None).with_context(|| {
            format!(
                "can't snapshot SQLite database {} to {}",
                legacy.display(),
                temp.display()
            )
        })?;

        let copied = Connection::open(&temp)
            .with_context(|| format!("can't open temporary database {}", temp.display()))?;
        copied.busy_timeout(Duration::from_secs(5))?;
        check_integrity(&copied, "migrated database")?;
        let source_schema = schema(&source)?;
        let copied_schema = schema(&copied)?;
        if source_schema != copied_schema {
            bail!(
                "migrated database schema differs from legacy database {}",
                legacy.display()
            );
        }
        let source_version: i64 = source.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let copied_version: i64 = copied.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if source_version != copied_version {
            bail!(
                "migrated database user_version {copied_version} differs from legacy {source_version}"
            );
        }
        drop(copied);
        drop(source);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = metadata.permissions().mode() & 0o7777;
        fs::set_permissions(&temp, fs::Permissions::from_mode(mode))
            .with_context(|| format!("can't preserve permissions on {}", temp.display()))?;
    }

    sync_file(&temp)?;
    if entry_exists(target)? || entry_exists(&target_wal)? || entry_exists(&target_shm)? {
        bail!(
            "target database {} or its sidecars appeared during migration; refusing to overwrite",
            target.display()
        );
    }
    fs::rename(&temp, target).with_context(|| {
        format!(
            "can't atomically publish migrated database {} as {}",
            temp.display(),
            target.display()
        )
    })?;
    temp_guard.disarm();
    sync_dir_best_effort(parent);

    if let Err(error) = move_legacy(legacy, &backup) {
        let rollback_note = if error.legacy_restored {
            match remove_published_target(target) {
                Ok(()) => {
                    sync_dir_best_effort(parent);
                    "published target rolled back after legacy move failed".to_string()
                }
                Err(rollback_error) => {
                    format!("published target rollback also failed: {rollback_error:#}")
                }
            }
        } else {
            "legacy files were not fully restored; published target left in place".to_string()
        };
        return Err(anyhow::Error::new(error).context(rollback_note));
    }
    sync_dir_best_effort(parent_dir(legacy));
    Ok(Outcome::Migrated { backup })
}

fn remove_published_target(target: &Path) -> Result<()> {
    let mut errors = Vec::new();
    for suffix in ["", "-wal", "-shm"] {
        let path = with_suffix(target, suffix);
        match fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => errors.push(format!("{}: {error}", path.display())),
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        bail!("can't remove published target files: {}", errors.join("; "))
    }
}

fn open_source(path: &Path) -> Result<Connection> {
    // Bundled SQLite is compiled with SQLITE_USE_URI, so even without the
    // SQLITE_OPEN_URI flag a legacy filename that starts with `file:` would be
    // parsed as a URI. Canonicalizing to an absolute path keeps it literal.
    let absolute = fs::canonicalize(path)
        .with_context(|| format!("can't resolve legacy database {}", path.display()))?;
    // Open without CREATE so a racing deletion cannot turn into an empty source.
    let flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let connection = Connection::open_with_flags(&absolute, flags)
        .with_context(|| format!("can't open legacy database {}", path.display()))?;
    connection.busy_timeout(Duration::from_secs(5))?;
    Ok(connection)
}

fn check_integrity(connection: &Connection, what: &str) -> Result<()> {
    let mut statement = connection.prepare("PRAGMA integrity_check")?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if rows.len() == 1 && rows[0].eq_ignore_ascii_case("ok") {
        Ok(())
    } else {
        bail!(
            "SQLite integrity_check failed for {what}: {}",
            rows.join("; ")
        );
    }
}

type SchemaRow = (String, String, String);

fn schema(connection: &Connection) -> rusqlite::Result<Vec<SchemaRow>> {
    let mut statement = connection
        .prepare("SELECT type, name, COALESCE(sql, '') FROM sqlite_master ORDER BY type, name")?;
    statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
        .collect()
}

/// Failure while moving the legacy database and sidecars to backup names.
///
/// `legacy_restored` is true when every previously renamed legacy file was
/// moved back, so the legacy database is intact and the caller can safely roll
/// back a target that was already published.
#[derive(Debug)]
struct MoveLegacyError {
    message: String,
    legacy_restored: bool,
}

impl std::fmt::Display for MoveLegacyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for MoveLegacyError {}

fn move_legacy_to_backup(legacy: &Path, backup: &Path) -> std::result::Result<(), MoveLegacyError> {
    let pairs = [
        (legacy.to_path_buf(), backup.to_path_buf()),
        (with_suffix(legacy, "-wal"), with_suffix(backup, "-wal")),
        (with_suffix(legacy, "-shm"), with_suffix(backup, "-shm")),
    ];
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (from, to) in pairs {
        match move_legacy_entry(&from, &to) {
            Ok(false) => continue,
            Ok(true) => moved.push((from, to)),
            Err(error) => {
                let error = error.context(format!(
                    "can't move legacy database file {} to {}",
                    from.display(),
                    to.display()
                ));
                return Err(rollback_legacy_move(error, &moved));
            }
        }
    }
    Ok(())
}

fn move_legacy_entry(from: &Path, to: &Path) -> Result<bool> {
    if !entry_exists(from)? {
        return Ok(false);
    }
    if entry_exists(to)? {
        bail!("destination {} already exists", to.display());
    }
    fs::rename(from, to)
        .with_context(|| format!("can't rename {} to {}", from.display(), to.display()))?;
    Ok(true)
}

fn rollback_legacy_move(error: anyhow::Error, moved: &[(PathBuf, PathBuf)]) -> MoveLegacyError {
    let mut rollback_errors = Vec::new();
    for (moved_from, moved_to) in moved.iter().rev() {
        if let Err(undo) = fs::rename(moved_to, moved_from) {
            rollback_errors.push(format!(
                "{} -> {}: {undo}",
                moved_to.display(),
                moved_from.display()
            ));
        }
    }
    let rollback = if rollback_errors.is_empty() {
        if moved.is_empty() {
            "no legacy files were moved".to_string()
        } else {
            "legacy files were restored".to_string()
        }
    } else {
        format!("rollback also failed: {}", rollback_errors.join("; "))
    };
    MoveLegacyError {
        message: format!("{error:#} ({rollback})"),
        legacy_restored: rollback_errors.is_empty(),
    }
}

fn sync_file(path: &Path) -> Result<()> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .with_context(|| format!("can't open {} for syncing", path.display()))?;
    file.sync_all()
        .with_context(|| format!("can't sync {}", path.display()))
}

fn sync_dir_best_effort(dir: &Path) {
    #[cfg(unix)]
    {
        if let Ok(file) = File::open(dir) {
            let _ = file.sync_all();
        }
    }
    #[cfg(not(unix))]
    let _ = dir;
}

fn entry_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("can't inspect {}", path.display())),
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut value = path.as_os_str().to_os_string();
    value.push(suffix);
    PathBuf::from(value)
}

fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

fn temp_path(target: &Path) -> PathBuf {
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "database".to_string());
    let mut path = parent_dir(target).to_path_buf();
    path.push(format!(
        ".{name}.migrating-{}-{:016x}.tmp",
        std::process::id(),
        rand::random::<u64>()
    ));
    path
}

struct TempGuard {
    path: PathBuf,
    armed: bool,
}

impl TempGuard {
    fn new(path: PathBuf) -> Self {
        Self { path, armed: true }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for TempGuard {
    fn drop(&mut self) {
        if self.armed {
            for suffix in ["", "-journal", "-wal", "-shm"] {
                let _ = fs::remove_file(with_suffix(&self.path, suffix));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::codes::{Bindings, Owner};
    use rusqlite::params;
    use sha2::{Digest, Sha256};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "airhand-db-migrate-test-{:016x}",
                rand::random::<u64>()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    const KEY: [u8; 32] = [0xAB; 32];
    const FIXED_CODE: u32 = 123456;
    const RETIRED_CODE: u32 = 654321;

    fn hash_for(secret: &[u8; 16]) -> Vec<u8> {
        let mut hash = Sha256::new();
        hash.update(b"airhand code binding v1\0");
        hash.update(secret);
        hash.finalize().to_vec()
    }

    fn seed_values(db: &Connection) {
        db.execute(
            "INSERT INTO extra_table (id, note) VALUES (7, 'keep me')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO meta (key, value) VALUES ('server_key', ?1)",
            params![KEY.as_slice()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO fixed_codes (code, secret_hash, last_seen, prev_hash)
             VALUES (?1, ?2, 1700000000, ?3)",
            params![FIXED_CODE, hash_for(&[7; 16]), b"previous-hash".as_slice()],
        )
        .unwrap();
        db.execute(
            "INSERT INTO retired_codes (code, retired_at) VALUES (?1, 1700000100)",
            params![RETIRED_CODE],
        )
        .unwrap();
    }

    fn seed_db(path: &Path) -> Connection {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "BEGIN;
            CREATE TABLE fixed_codes (
                code INTEGER PRIMARY KEY,
                secret_hash BLOB NOT NULL,
                last_seen INTEGER NOT NULL,
                prev_hash BLOB
            );
            CREATE INDEX fixed_codes_last_seen ON fixed_codes (last_seen);
            CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL);
            CREATE TABLE retired_codes (
                code INTEGER PRIMARY KEY,
                retired_at INTEGER NOT NULL
            );
            CREATE INDEX retired_codes_retired_at ON retired_codes (retired_at);
            CREATE TABLE extra_table (id INTEGER PRIMARY KEY, note TEXT NOT NULL);
            PRAGMA user_version = 3;
            COMMIT;",
        )
        .unwrap();
        db
    }

    fn assert_seeded(path: &Path) {
        let db = Connection::open(path).unwrap();
        assert_eq!(
            db.query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "ok"
        );
        let version: i64 = db
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, 3);
        let key: Vec<u8> = db
            .query_row(
                "SELECT value FROM meta WHERE key = 'server_key'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(key, KEY);
        let fixed = db
            .query_row(
                "SELECT code, secret_hash, last_seen, prev_hash FROM fixed_codes",
                [],
                |row| {
                    Ok((
                        row.get::<_, u32>(0)?,
                        row.get::<_, Vec<u8>>(1)?,
                        row.get::<_, i64>(2)?,
                        row.get::<_, Option<Vec<u8>>>(3)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            fixed,
            (
                FIXED_CODE,
                hash_for(&[7; 16]),
                1700000000,
                Some(b"previous-hash".to_vec())
            )
        );
        let retired: (u32, i64) = db
            .query_row("SELECT code, retired_at FROM retired_codes", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(retired, (RETIRED_CODE, 1700000100));
        let note: String = db
            .query_row("SELECT note FROM extra_table WHERE id = 7", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(note, "keep me");
    }

    fn temp_files_in(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.contains(".migrating-"))
            .collect()
    }

    #[test]
    fn migrates_preserving_tables_key_fixed_and_retired_codes() {
        let temp = TempDir::new();
        let legacy = temp.path().join("data").join("airhand.db");
        let target = temp.path().join("new-data").join("rete.db");
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);

        let outcome = migrate(&legacy, &target).unwrap();
        let backup = with_suffix(&legacy, BACKUP_SUFFIX);
        assert_eq!(
            outcome,
            Outcome::Migrated {
                backup: backup.clone()
            }
        );
        assert!(target.exists());
        assert!(!legacy.exists());
        assert!(backup.exists());
        assert!(temp_files_in(target.parent().unwrap()).is_empty());
        assert_seeded(&target);
        assert_seeded(&backup);

        // The migrated database is directly usable by the server's own loader.
        let bindings = Bindings::open(Some(&target)).unwrap();
        assert_eq!(bindings.server_key(), KEY);
        assert_eq!(bindings.len(), 1);
        assert_eq!(bindings.retired_len(), 1);
        assert_eq!(bindings.check(FIXED_CODE, &[7; 16]), Owner::Current);
        assert_eq!(bindings.check(RETIRED_CODE, &[7; 16]), Owner::Other);
        drop(bindings);

        // Rerunning after a completed migration is an idempotent no-op.
        let target_bytes = fs::read(&target).unwrap();
        let backup_bytes = fs::read(&backup).unwrap();
        assert_eq!(migrate(&legacy, &target).unwrap(), Outcome::AlreadyMigrated);
        assert_eq!(fs::read(&target).unwrap(), target_bytes);
        assert_eq!(fs::read(&backup).unwrap(), backup_bytes);
    }

    #[test]
    fn migrates_committed_wal_contents_and_moves_sidecars() {
        let temp = TempDir::new();
        let source_dir = temp.path().join("live");
        let legacy = source_dir.join("airhand.db");
        let db = seed_db(&legacy);
        db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
            .unwrap();
        seed_values(&db);
        let wal = with_suffix(&legacy, "-wal");
        let shm = with_suffix(&legacy, "-shm");
        assert!(wal.exists() && fs::metadata(&wal).unwrap().len() > 0);
        assert!(shm.exists());

        // Copy the files while the connection is open to simulate a crashed
        // server whose committed rows still live only in the WAL.
        let crashed_dir = temp.path().join("crashed");
        fs::create_dir_all(&crashed_dir).unwrap();
        let crashed = crashed_dir.join("airhand.db");
        fs::copy(&legacy, &crashed).unwrap();
        fs::copy(&wal, with_suffix(&crashed, "-wal")).unwrap();
        fs::copy(&shm, with_suffix(&crashed, "-shm")).unwrap();
        drop(db);
        assert!(fs::metadata(with_suffix(&crashed, "-wal")).unwrap().len() > 0);

        let target = temp.path().join("target").join("rete.db");
        let outcome = migrate(&crashed, &target).unwrap();
        let backup = with_suffix(&crashed, BACKUP_SUFFIX);
        assert_eq!(
            outcome,
            Outcome::Migrated {
                backup: backup.clone()
            }
        );

        assert_seeded(&target);
        assert_seeded(&backup);
        assert!(!crashed.exists());
        assert!(!with_suffix(&crashed, "-wal").exists());
        assert!(!with_suffix(&crashed, "-shm").exists());
        for suffix in ["-wal", "-shm"] {
            let moved = with_suffix(&backup, suffix);
            if moved.exists() {
                assert!(moved.is_file());
            }
        }
        assert!(temp_files_in(target.parent().unwrap()).is_empty());
    }

    #[test]
    fn refuses_when_both_legacy_and_target_exist() {
        let temp = TempDir::new();
        let legacy = temp.path().join("airhand.db");
        let target = temp.path().join("rete.db");
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);
        let other = Connection::open(&target).unwrap();
        other
            .execute_batch(
                "CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('target');",
            )
            .unwrap();
        drop(other);
        let legacy_bytes = fs::read(&legacy).unwrap();
        let target_bytes = fs::read(&target).unwrap();

        let error = migrate(&legacy, &target).unwrap_err();
        assert!(
            format!("{error:#}").contains("both legacy database"),
            "unexpected error: {error:#}"
        );
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
        assert_eq!(fs::read(&target).unwrap(), target_bytes);
        assert!(!with_suffix(&legacy, BACKUP_SUFFIX).exists());
        assert!(temp_files_in(temp.path()).is_empty());
    }

    #[test]
    fn nothing_and_already_migrated_are_noops() {
        let temp = TempDir::new();
        let legacy = temp.path().join("missing").join("airhand.db");
        let target = temp.path().join("missing-target").join("rete.db");
        assert_eq!(migrate(&legacy, &target).unwrap(), Outcome::Nothing);
        assert!(!legacy.exists());
        assert!(!target.exists());
        assert!(!target.parent().unwrap().exists());

        let target = temp.path().join("existing.db");
        fs::write(&target, b"existing target placeholder").unwrap();
        assert_eq!(migrate(&legacy, &target).unwrap(), Outcome::AlreadyMigrated);
        assert_eq!(fs::read(&target).unwrap(), b"existing target placeholder");
    }

    #[test]
    fn fails_closed_on_backup_collision_and_orphan_sidecars() {
        let temp = TempDir::new();
        let legacy = temp.path().join("airhand.db");
        let target = temp.path().join("rete.db");
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);
        let legacy_bytes = fs::read(&legacy).unwrap();

        let backup = with_suffix(&legacy, BACKUP_SUFFIX);
        fs::write(&backup, b"older backup").unwrap();
        let error = migrate(&legacy, &target).unwrap_err();
        assert!(
            format!("{error:#}").contains("refusing to overwrite existing backup"),
            "unexpected error: {error:#}"
        );
        assert!(!target.exists());
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
        assert_eq!(fs::read(&backup).unwrap(), b"older backup");
        fs::remove_file(&backup).unwrap();

        let target_wal = with_suffix(&target, "-wal");
        fs::write(&target_wal, b"orphan wal").unwrap();
        let error = migrate(&legacy, &target).unwrap_err();
        assert!(
            format!("{error:#}").contains("sidecar"),
            "unexpected error: {error:#}"
        );
        assert!(!target.exists());
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
        assert_eq!(fs::read(&target_wal).unwrap(), b"orphan wal");
    }

    #[test]
    fn corrupt_legacy_fails_without_publishing_target() {
        let temp = TempDir::new();
        let legacy = temp.path().join("airhand.db");
        let target = temp.path().join("target").join("rete.db");
        fs::write(&legacy, b"this is not a SQLite database").unwrap();
        let legacy_bytes = fs::read(&legacy).unwrap();

        assert!(migrate(&legacy, &target).is_err());
        assert!(!target.exists());
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
        assert!(!with_suffix(&legacy, BACKUP_SUFFIX).exists());
        assert!(temp_files_in(target.parent().unwrap_or(temp.path())).is_empty());
    }

    #[test]
    fn moves_legacy_and_sidecars_to_backup_and_rolls_back_on_conflict() {
        let temp = TempDir::new();
        let legacy = temp.path().join("airhand.db");
        let backup = with_suffix(&legacy, BACKUP_SUFFIX);
        fs::write(&legacy, b"main").unwrap();
        fs::write(with_suffix(&legacy, "-wal"), b"wal").unwrap();
        fs::write(with_suffix(&legacy, "-shm"), b"shm").unwrap();

        move_legacy_to_backup(&legacy, &backup).unwrap();
        assert!(!legacy.exists());
        assert_eq!(fs::read(&backup).unwrap(), b"main");
        assert_eq!(fs::read(with_suffix(&backup, "-wal")).unwrap(), b"wal");
        assert_eq!(fs::read(with_suffix(&backup, "-shm")).unwrap(), b"shm");

        // A backup sidecar that appears after the main file moved triggers a
        // rollback of the earlier rename.
        let legacy = temp.path().join("second.db");
        let backup = with_suffix(&legacy, BACKUP_SUFFIX);
        fs::write(&legacy, b"main").unwrap();
        fs::write(with_suffix(&legacy, "-wal"), b"wal").unwrap();
        fs::write(with_suffix(&backup, "-wal"), b"existing").unwrap();
        assert!(move_legacy_to_backup(&legacy, &backup).is_err());
        assert_eq!(fs::read(&legacy).unwrap(), b"main");
        assert!(!backup.exists());
        assert_eq!(fs::read(with_suffix(&legacy, "-wal")).unwrap(), b"wal");
        assert_eq!(fs::read(with_suffix(&backup, "-wal")).unwrap(), b"existing");
    }

    #[test]
    fn identical_paths_are_rejected() {
        let temp = TempDir::new();
        let path = temp.path().join("airhand.db");
        assert!(migrate(&path, &path).is_err());
        assert!(!path.exists());
    }

    #[test]
    fn legacy_move_failure_rolls_back_published_target() {
        let temp = TempDir::new();
        let legacy = temp.path().join("airhand.db");
        let target = temp.path().join("target").join("rete.db");
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);
        let legacy_bytes = fs::read(&legacy).unwrap();
        let backup = with_suffix(&legacy, BACKUP_SUFFIX);

        let hook_target = target.clone();
        let error = migrate_with(&legacy, &target, move |_legacy, _backup| {
            // Simulate target sidecars appearing while the legacy move fails.
            fs::write(with_suffix(&hook_target, "-wal"), b"partial wal").unwrap();
            fs::write(with_suffix(&hook_target, "-shm"), b"partial shm").unwrap();
            Err(MoveLegacyError {
                message: "injected legacy move failure".to_string(),
                legacy_restored: true,
            })
        })
        .unwrap_err();
        let rendered = format!("{error:#}");
        assert!(
            rendered.contains("published target rolled back"),
            "{rendered}"
        );
        assert!(
            rendered.contains("injected legacy move failure"),
            "{rendered}"
        );
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
        assert!(!backup.exists());
        assert!(!target.exists());
        assert!(!with_suffix(&target, "-wal").exists());
        assert!(!with_suffix(&target, "-shm").exists());
        assert!(temp_files_in(target.parent().unwrap()).is_empty());

        // With the legacy files restored, a retry migrates cleanly.
        assert!(matches!(
            migrate(&legacy, &target).unwrap(),
            Outcome::Migrated { .. }
        ));
        assert_seeded(&target);
    }

    #[test]
    fn legacy_move_failure_keeps_target_when_legacy_not_restored() {
        let temp = TempDir::new();
        let legacy = temp.path().join("airhand.db");
        let target = temp.path().join("rete.db");
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);
        let legacy_bytes = fs::read(&legacy).unwrap();

        let error = migrate_with(&legacy, &target, |_legacy, _backup| {
            Err(MoveLegacyError {
                message: "injected split legacy failure".to_string(),
                legacy_restored: false,
            })
        })
        .unwrap_err();
        let rendered = format!("{error:#}");
        assert!(
            rendered.contains("published target left in place"),
            "{rendered}"
        );
        assert!(target.exists());
        assert_seeded(&target);
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
    }

    #[test]
    fn migrate_startup_fails_closed_only_when_both_are_missing() {
        let temp = TempDir::new();
        let legacy = temp.path().join("missing").join("airhand.db");
        let target = temp.path().join("missing-target").join("rete.db");

        let error = migrate_startup(&legacy, &target, false).unwrap_err();
        let rendered = format!("{error:#}");
        assert!(rendered.contains(ALLOW_EMPTY_ENV), "{rendered}");
        assert!(!legacy.exists());
        assert!(!target.exists());
        assert!(!target.parent().unwrap().exists());

        assert_eq!(
            migrate_startup(&legacy, &target, true).unwrap(),
            Outcome::Nothing
        );
        assert!(!target.exists());
        assert!(!target.parent().unwrap().exists());

        let existing_target = temp.path().join("existing.db");
        fs::write(&existing_target, b"existing target").unwrap();
        assert_eq!(
            migrate_startup(&legacy, &existing_target, false).unwrap(),
            Outcome::AlreadyMigrated
        );
        assert_eq!(fs::read(&existing_target).unwrap(), b"existing target");
    }

    #[test]
    fn cli_and_env_parsing() {
        let flag = OsString::from(CLI_FLAG);
        assert_eq!(parse_cli(&[]).unwrap(), None);
        assert_eq!(parse_cli(&[OsString::from("ignored")]).unwrap(), None);
        assert_eq!(
            parse_cli(&[flag.clone(), OsString::from("a.db"), OsString::from("b.db")]).unwrap(),
            Some((PathBuf::from("a.db"), PathBuf::from("b.db")))
        );
        assert!(parse_cli(&[flag.clone()]).is_err());
        assert!(parse_cli(&[flag, OsString::from("only")]).is_err());
        assert!(
            parse_cli(&[
                OsString::from(CLI_FLAG),
                OsString::from("a"),
                OsString::from("b"),
                OsString::from("c")
            ])
            .is_err()
        );

        assert_eq!(parse_migrate_from(None), None);
        assert_eq!(parse_migrate_from(Some("")), None);
        assert_eq!(parse_migrate_from(Some("   ")), None);
        assert_eq!(
            parse_migrate_from(Some("  /data/airhand.db \n")),
            Some(PathBuf::from("/data/airhand.db"))
        );

        assert!(!parse_allow_empty(None));
        assert!(!parse_allow_empty(Some("")));
        assert!(!parse_allow_empty(Some("0")));
        assert!(!parse_allow_empty(Some("true")));
        assert!(parse_allow_empty(Some("1")));
        assert!(parse_allow_empty(Some(" 1 \n")));
    }

    #[test]
    fn cli_mode_round_trip_through_parse_and_migrate() {
        let temp = TempDir::new();
        let legacy = temp.path().join("airhand.db");
        let target = temp.path().join("rete.db");
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);

        let args = [
            OsString::from(CLI_FLAG),
            legacy.as_os_str().to_os_string(),
            target.as_os_str().to_os_string(),
        ];
        let (from, to) = parse_cli(&args).unwrap().unwrap();
        let outcome = migrate(&from, &to).unwrap();
        assert!(matches!(outcome, Outcome::Migrated { .. }));
        assert_seeded(&to);
        assert!(describe(&outcome, &from, &to).contains("migrated SQLite database"));
    }

    fn env_map<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |key| {
            pairs
                .iter()
                .find(|(name, _)| *name == key)
                .map(|(_, value)| (*value).to_string())
        }
    }

    #[test]
    fn startup_db_resolution_precedence_and_overrides() {
        let cert = Path::new("/srv/rete/data/cert.pem");
        let default = resolve_startup_db(cert, env_map(&[]));
        assert_eq!(default.path, PathBuf::from("/srv/rete/data/rete.db"));
        assert_eq!(
            default.migration,
            StartupMigration::AutoSibling {
                legacy: PathBuf::from("/srv/rete/data/airhand.db")
            }
        );

        let blanks = resolve_startup_db(
            cert,
            env_map(&[(RETE_DB_ENV, ""), (AIRHAND_DB_ENV, " \t ")]),
        );
        assert_eq!(blanks, default);

        let airhand = resolve_startup_db(
            cert,
            env_map(&[(AIRHAND_DB_ENV, "/data/legacy-override.db")]),
        );
        assert_eq!(airhand.path, PathBuf::from("/data/legacy-override.db"));
        assert_eq!(airhand.migration, StartupMigration::None);

        let both = resolve_startup_db(
            cert,
            env_map(&[
                (AIRHAND_DB_ENV, "/data/legacy-override.db"),
                (RETE_DB_ENV, "/data/rete-override.db"),
            ]),
        );
        assert_eq!(both.path, PathBuf::from("/data/rete-override.db"));
        assert_eq!(both.migration, StartupMigration::None);

        let blank_rete_wins_fallback = resolve_startup_db(
            cert,
            env_map(&[
                (RETE_DB_ENV, "   "),
                (AIRHAND_DB_ENV, "/data/legacy-override.db"),
            ]),
        );
        assert_eq!(
            blank_rete_wins_fallback.path,
            PathBuf::from("/data/legacy-override.db")
        );
        assert_eq!(blank_rete_wins_fallback.migration, StartupMigration::None);

        // Explicit override values are exact paths (no trimming) and skip
        // automatic sibling migration even when they point at the default name.
        let exact = resolve_startup_db(cert, env_map(&[(RETE_DB_ENV, " /data/custom.db ")]));
        assert_eq!(exact.path, PathBuf::from(" /data/custom.db "));
        assert_eq!(exact.migration, StartupMigration::None);

        let explicit_default =
            resolve_startup_db(cert, env_map(&[(RETE_DB_ENV, "/srv/rete/data/rete.db")]));
        assert_eq!(explicit_default.migration, StartupMigration::None);

        let relative_cert = resolve_startup_db(Path::new("cert.pem"), env_map(&[]));
        assert_eq!(relative_cert.path, PathBuf::from("rete.db"));
        assert_eq!(
            relative_cert.migration,
            StartupMigration::AutoSibling {
                legacy: PathBuf::from("airhand.db")
            }
        );
    }

    #[test]
    fn startup_db_migration_env_aliases_and_precedence() {
        let cert = Path::new("/srv/data/cert.pem");

        let legacy_hook = resolve_startup_db(
            cert,
            env_map(&[(MIGRATE_FROM_ENV, "  /legacy/airhand.db \n")]),
        );
        assert_eq!(legacy_hook.path, PathBuf::from("/srv/data/rete.db"));
        assert_eq!(
            legacy_hook.migration,
            StartupMigration::Explicit {
                legacy: PathBuf::from("/legacy/airhand.db"),
                allow_empty: false,
            }
        );

        let new_hook = resolve_startup_db(
            cert,
            env_map(&[
                (RETE_MIGRATE_FROM_ENV, "/new/legacy.db"),
                (MIGRATE_FROM_ENV, "/old/legacy.db"),
                (RETE_ALLOW_EMPTY_ENV, "1"),
                (ALLOW_EMPTY_ENV, "0"),
            ]),
        );
        assert_eq!(
            new_hook.migration,
            StartupMigration::Explicit {
                legacy: PathBuf::from("/new/legacy.db"),
                allow_empty: true,
            }
        );

        let blank_new_falls_back = resolve_startup_db(
            cert,
            env_map(&[
                (RETE_MIGRATE_FROM_ENV, "  "),
                (MIGRATE_FROM_ENV, "/old/legacy.db"),
                (RETE_ALLOW_EMPTY_ENV, ""),
                (ALLOW_EMPTY_ENV, " 1 "),
            ]),
        );
        assert_eq!(
            blank_new_falls_back.migration,
            StartupMigration::Explicit {
                legacy: PathBuf::from("/old/legacy.db"),
                allow_empty: true,
            }
        );

        let new_allow_zero_overrides_legacy = resolve_startup_db(
            cert,
            env_map(&[
                (MIGRATE_FROM_ENV, "/old/legacy.db"),
                (RETE_ALLOW_EMPTY_ENV, "0"),
                (ALLOW_EMPTY_ENV, "1"),
            ]),
        );
        assert_eq!(
            new_allow_zero_overrides_legacy.migration,
            StartupMigration::Explicit {
                legacy: PathBuf::from("/old/legacy.db"),
                allow_empty: false,
            }
        );

        // An explicit DB override still receives an explicit migrate-from hook,
        // but never automatic sibling migration.
        let override_with_hook = resolve_startup_db(
            cert,
            env_map(&[
                (RETE_DB_ENV, "/custom/rete.db"),
                (MIGRATE_FROM_ENV, "/legacy/airhand.db"),
            ]),
        );
        assert_eq!(override_with_hook.path, PathBuf::from("/custom/rete.db"));
        assert_eq!(
            override_with_hook.migration,
            StartupMigration::Explicit {
                legacy: PathBuf::from("/legacy/airhand.db"),
                allow_empty: false,
            }
        );
    }

    #[test]
    fn automatic_sibling_plan_handles_fresh_migrate_and_conflict() {
        let temp = TempDir::new();
        let data = temp.path().join("data");
        let cert = data.join("cert.pem");
        let legacy = data.join("airhand.db");
        let target = data.join("rete.db");

        // Fresh install: neither file exists; nothing is created before the
        // server opens the target database normally.
        let plan = resolve_startup_db(&cert, env_map(&[]));
        assert_eq!(plan.path, target);
        let run = plan.prepare().unwrap().unwrap();
        assert_eq!(run.legacy, legacy);
        assert_eq!(run.outcome, Outcome::Nothing);
        assert!(!legacy.exists() && !target.exists());

        // Legacy present, target absent: automatic migration runs once.
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);
        let run = plan.prepare().unwrap().unwrap();
        let backup = with_suffix(&legacy, BACKUP_SUFFIX);
        assert_eq!(
            run.outcome,
            Outcome::Migrated {
                backup: backup.clone()
            }
        );
        assert_seeded(&target);
        assert_seeded(&backup);
        assert!(!legacy.exists());

        // Subsequent startup with only the target present is a no-op.
        let target_bytes = fs::read(&target).unwrap();
        let run = plan.prepare().unwrap().unwrap();
        assert_eq!(run.outcome, Outcome::AlreadyMigrated);
        assert_eq!(fs::read(&target).unwrap(), target_bytes);

        // Both present: fail closed before modifying either file.
        let backup = with_suffix(&legacy, BACKUP_SUFFIX);
        let backup_bytes = fs::read(&backup).unwrap();
        fs::write(&legacy, b"conflicting legacy").unwrap();
        let legacy_bytes = fs::read(&legacy).unwrap();
        let error = plan.prepare().unwrap_err();
        let rendered = format!("{error:#}");
        assert!(rendered.contains("both legacy database"), "{rendered}");
        assert!(
            rendered.contains(legacy.to_string_lossy().as_ref()),
            "{rendered}"
        );
        assert!(
            rendered.contains(target.to_string_lossy().as_ref()),
            "{rendered}"
        );
        assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
        assert_eq!(fs::read(&target).unwrap(), target_bytes);
        assert_eq!(fs::read(&backup).unwrap(), backup_bytes);
    }

    #[test]
    fn explicit_override_skips_automatic_sibling_migration() {
        let temp = TempDir::new();
        let data = temp.path().join("data");
        let cert = data.join("cert.pem");
        let legacy = data.join("airhand.db");
        let custom = temp.path().join("custom.db");
        let db = seed_db(&legacy);
        seed_values(&db);
        drop(db);
        let legacy_bytes = fs::read(&legacy).unwrap();

        for (key, expected) in [
            (RETE_DB_ENV, custom.clone()),
            (AIRHAND_DB_ENV, custom.clone()),
        ] {
            let plan = resolve_startup_db(&cert, env_map(&[(key, custom.to_str().unwrap())]));
            assert_eq!(plan.path, expected);
            assert_eq!(plan.migration, StartupMigration::None);
            assert!(plan.prepare().unwrap().is_none());
            assert!(!custom.exists());
            assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
            assert!(!with_suffix(&legacy, BACKUP_SUFFIX).exists());
        }
    }

    #[test]
    fn explicit_migration_alias_keeps_startup_fail_closed_policy() {
        let temp = TempDir::new();
        let legacy = temp.path().join("missing").join("airhand.db");
        let target = temp.path().join("data").join("rete.db");
        let cert = temp.path().join("certs").join("cert.pem");

        let plan = resolve_startup_db(
            &cert,
            env_map(&[
                (RETE_DB_ENV, target.to_str().unwrap()),
                (RETE_MIGRATE_FROM_ENV, legacy.to_str().unwrap()),
            ]),
        );
        let error = plan.prepare().unwrap_err();
        let rendered = format!("{error:#}");
        assert!(rendered.contains(RETE_ALLOW_EMPTY_ENV), "{rendered}");
        assert!(rendered.contains(ALLOW_EMPTY_ENV), "{rendered}");
        assert!(!target.exists());

        let plan = resolve_startup_db(
            &cert,
            env_map(&[
                (RETE_DB_ENV, target.to_str().unwrap()),
                (RETE_MIGRATE_FROM_ENV, legacy.to_str().unwrap()),
                (RETE_ALLOW_EMPTY_ENV, "1"),
            ]),
        );
        let run = plan.prepare().unwrap().unwrap();
        assert_eq!(run.outcome, Outcome::Nothing);
        assert!(!target.exists());
    }
}
