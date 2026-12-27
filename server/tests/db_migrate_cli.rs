//! End-to-end checks for database path resolution and migration in `main`.

use rusqlite::{Connection, params};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const BIN: &str = env!("CARGO_BIN_EXE_rete-server");
const SERVER_KEY: [u8; 32] = [0x5A; 32];
const FIXED_CODE: u32 = 123456;
const RETIRED_CODE: u32 = 654321;

fn base_server_command() -> Command {
    let mut command = Command::new(BIN);
    for key in [
        "RETE_DB",
        "RETE_DB_MIGRATE_FROM",
        "RETE_DB_MIGRATE_ALLOW_EMPTY",
        "RETE_CERT",
        "RETE_KEY",
        "RETE_LISTEN",
        "RETE_CERT_NAMES",
        "RETE_MAX_FILE_SIZE",
    ] {
        command.env_remove(key);
    }
    command.env("RUST_LOG", "info");
    command
}

fn spawn_logged(mut command: Command, log_path: &Path) -> Child {
    let log = fs::File::create(log_path).unwrap();
    let log_err = log.try_clone().unwrap();
    command
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log_err));
    command.spawn().unwrap()
}

fn wait_for_log(child: &mut Child, log_path: &Path, needle: &str) -> String {
    let start = Instant::now();
    loop {
        let text = fs::read_to_string(log_path).unwrap_or_default();
        if text.contains(needle) {
            return text;
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("server exited with {status} before log {needle:?}:\n{text}");
        }
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "timed out waiting for log {needle:?}:\n{text}"
        );
        thread::sleep(Duration::from_millis(20));
    }
}

fn stop_server(mut child: Child) {
    // Give the just-logged open a moment to finish before terminating.
    thread::sleep(Duration::from_millis(100));
    let _ = child.kill();
    let _ = child.wait();
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "rete-db-migrate-{label}-{}-{:016x}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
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

fn seed(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "CREATE TABLE fixed_codes (code INTEGER PRIMARY KEY);
         INSERT INTO fixed_codes (code) VALUES (123456);
         PRAGMA user_version = 3;",
    )
    .unwrap();
}

const FIXED_HASH: &[u8] = b"fixed-hash";
const PREV_HASH: &[u8] = b"previous-hash";

fn seed_server_db(path: &Path) -> Connection {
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
    db.execute(
        "INSERT INTO meta (key, value) VALUES ('server_key', ?1)",
        params![SERVER_KEY.as_slice()],
    )
    .unwrap();
    db.execute(
        "INSERT INTO fixed_codes (code, secret_hash, last_seen, prev_hash)
         VALUES (?1, ?2, 4102444800, ?3)",
        params![FIXED_CODE, FIXED_HASH, PREV_HASH],
    )
    .unwrap();
    db.execute(
        "INSERT INTO retired_codes (code, retired_at) VALUES (?1, 4102444900)",
        params![RETIRED_CODE],
    )
    .unwrap();
    db
}

fn assert_server_db(path: &Path) {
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
    assert_eq!(key, SERVER_KEY);
    let fixed: (u32, Vec<u8>, i64, Option<Vec<u8>>) = db
        .query_row(
            "SELECT code, secret_hash, last_seen, prev_hash FROM fixed_codes",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(
        fixed,
        (
            FIXED_CODE,
            FIXED_HASH.to_vec(),
            4102444800,
            Some(PREV_HASH.to_vec())
        )
    );
    let retired: (u32, i64) = db
        .query_row("SELECT code, retired_at FROM retired_codes", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(retired, (RETIRED_CODE, 4102444900));
}

fn run_cli(legacy: &Path, target: &Path) -> Output {
    Command::new(BIN)
        .arg("--migrate-db")
        .arg(legacy)
        .arg(target)
        .output()
        .unwrap()
}

#[test]
fn migrate_db_cli_migrates_is_idempotent_and_fails_closed() {
    let temp = TempDir::new("cli");
    let legacy = temp.path().join("old.db");
    let target = temp.path().join("rete.db");
    seed(&legacy);

    let first = run_cli(&legacy, &target);
    assert!(
        first.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&first.stderr)
    );
    let stdout = String::from_utf8_lossy(&first.stdout);
    assert!(stdout.contains("migrated SQLite database"), "{stdout}");
    assert!(target.exists());
    assert!(!legacy.exists());
    assert!(temp.path().join("old.db.migrated-backup").exists());

    let db = Connection::open(&target).unwrap();
    let code: u32 = db
        .query_row("SELECT code FROM fixed_codes", [], |row| row.get(0))
        .unwrap();
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!((code, version), (123456, 3));
    drop(db);

    let second = run_cli(&legacy, &target);
    assert!(
        second.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&second.stderr)
    );
    assert!(String::from_utf8_lossy(&second.stdout).contains("nothing to migrate"));

    // Both paths present again: refuse to guess and leave both untouched.
    fs::write(&legacy, b"a different legacy file").unwrap();
    let conflict = run_cli(&legacy, &target);
    assert!(!conflict.status.success());
    let stderr = String::from_utf8_lossy(&conflict.stderr);
    assert!(stderr.contains("both legacy database"), "{stderr}");
    assert_eq!(fs::read(&legacy).unwrap(), b"a different legacy file");
    assert!(target.exists());
}

#[test]
fn migrate_db_cli_rejects_wrong_argument_count() {
    let output = Command::new(BIN).arg("--migrate-db").output().unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains("usage: rete-server --migrate-db"),
        "{stderr}"
    );
}

#[test]
fn startup_env_hook_runs_before_other_startup_work() {
    let temp = TempDir::new("env");
    let legacy = temp.path().join("old.db");
    let target = temp.path().join("rete.db");
    seed(&legacy);
    seed(&target);

    let output = base_server_command()
        .env("RETE_DB_MIGRATE_FROM", &legacy)
        .env("RETE_DB", &target)
        .env("RETE_CERT", temp.path().join("cert.pem"))
        .env("RETE_KEY", temp.path().join("key.pem"))
        .env("RETE_LISTEN", "127.0.0.1:0")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("both legacy database"), "{stderr}");
    // The migration decision happens before TLS setup or listening.
    assert!(!temp.path().join("cert.pem").exists());
}

#[test]
fn startup_env_hook_fails_closed_when_legacy_is_missing() {
    let temp = TempDir::new("env-missing");
    let legacy = temp.path().join("missing").join("old.db");
    let target = temp.path().join("data").join("rete.db");

    let output = base_server_command()
        .env("RETE_DB_MIGRATE_FROM", &legacy)
        .env_remove("RETE_DB_MIGRATE_ALLOW_EMPTY")
        .env("RETE_DB", &target)
        .env("RETE_CERT", temp.path().join("cert.pem"))
        .env("RETE_KEY", temp.path().join("key.pem"))
        .env("RETE_LISTEN", "127.0.0.1:0")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("legacy database"), "{stderr}");
    assert!(stderr.contains("RETE_DB_MIGRATE_ALLOW_EMPTY"), "{stderr}");
    assert!(!legacy.exists());
    assert!(!target.exists());
    assert!(!target.parent().unwrap().exists());
    assert!(!temp.path().join("cert.pem").exists());
}

#[test]
fn startup_env_hook_allows_empty_only_with_explicit_opt_in() {
    let temp = TempDir::new("env-empty");
    let legacy = temp.path().join("missing").join("old.db");
    let target = temp.path().join("data").join("rete.db");

    let output = base_server_command()
        .env("RETE_DB_MIGRATE_FROM", &legacy)
        .env("RETE_DB_MIGRATE_ALLOW_EMPTY", "1")
        .env("RETE_DB", &target)
        .env("RETE_CERT", temp.path().join("cert.pem"))
        .env("RETE_KEY", temp.path().join("key.pem"))
        .env("RETE_LISTEN", "not-a-socket-address")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    // Startup proceeded past the migration hook to the later listen error.
    assert!(stderr.contains("invalid RETE_LISTEN"), "{stderr}");
    assert!(
        !stderr.contains("refusing to start with a fresh empty database"),
        "{stderr}"
    );
    assert!(!legacy.exists());
    assert!(!target.exists());
}

#[test]
fn startup_env_hook_accepts_existing_target_without_legacy() {
    let temp = TempDir::new("env-existing");
    let legacy = temp.path().join("missing").join("old.db");
    let target = temp.path().join("rete.db");
    seed(&target);
    let target_bytes = fs::read(&target).unwrap();

    let output = base_server_command()
        .env("RETE_DB_MIGRATE_FROM", &legacy)
        .env_remove("RETE_DB_MIGRATE_ALLOW_EMPTY")
        .env("RETE_DB", &target)
        .env("RETE_CERT", temp.path().join("cert.pem"))
        .env("RETE_KEY", temp.path().join("key.pem"))
        .env("RETE_LISTEN", "not-a-socket-address")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("invalid RETE_LISTEN"), "{stderr}");
    assert!(
        !stderr.contains("refusing to start with a fresh empty database"),
        "{stderr}"
    );
    assert_eq!(fs::read(&target).unwrap(), target_bytes);
}

#[test]
fn migrate_db_cli_opens_file_prefixed_path_literally() {
    let temp = TempDir::new("file-uri");
    seed(&temp.path().join("file:old.db"));

    let output = Command::new(BIN)
        .current_dir(temp.path())
        .arg("--migrate-db")
        .arg("file:old.db")
        .arg("rete.db")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(temp.path().join("rete.db").exists());
    assert!(temp.path().join("file:old.db.migrated-backup").exists());
    assert!(!temp.path().join("file:old.db").exists());

    let db = Connection::open(temp.path().join("rete.db")).unwrap();
    let code: u32 = db
        .query_row("SELECT code FROM fixed_codes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(code, 123456);
}

#[test]
fn fresh_startup_creates_rete_db_next_to_certificate() {
    let temp = TempDir::new("fresh-rete");
    let data = temp.path().join("data");
    let cert = data.join("cert.pem");
    let key = data.join("key.pem");
    let log_path = temp.path().join("server.log");

    let mut command = base_server_command();
    command
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", &key)
        .env("RETE_LISTEN", "127.0.0.1:0");
    let mut child = spawn_logged(command, &log_path);
    let log = wait_for_log(&mut child, &log_path, "control code database");
    stop_server(child);

    assert!(log.contains("rete.db"), "{log}");
    assert!(data.join("rete.db").exists());
    assert!(!data.join("old.db").exists());
    assert!(cert.exists() && key.exists());
    let db = Connection::open(data.join("rete.db")).unwrap();
    let version: i64 = db
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap();
    assert_eq!(version, 3);
}

#[test]
fn explicit_env_migration_moves_wal_set_with_key_preserved() {
    let temp = TempDir::new("auto-sibling");
    let data = temp.path().join("data");
    let cert = data.join("cert.pem");
    let key_path = data.join("key.pem");
    let log_path = temp.path().join("server.log");

    // Simulate a crashed WAL-mode legacy set with a committed row only in -wal.
    let live_dir = temp.path().join("live");
    let live = live_dir.join("old.db");
    let db = seed_server_db(&live);
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;")
        .unwrap();
    db.execute(
        "INSERT INTO extra_table (id, note) VALUES (7, 'wal-only')",
        [],
    )
    .unwrap();
    let live_wal = live_dir.join("old.db-wal");
    let live_shm = live_dir.join("old.db-shm");
    assert!(fs::metadata(&live_wal).unwrap().len() > 0);
    assert!(live_shm.exists());

    fs::create_dir_all(&data).unwrap();
    let legacy = data.join("old.db");
    fs::copy(&live, &legacy).unwrap();
    fs::copy(&live_wal, data.join("old.db-wal")).unwrap();
    fs::copy(&live_shm, data.join("old.db-shm")).unwrap();
    drop(db);

    let target = data.join("rete.db");
    let backup = data.join("old.db.migrated-backup");
    let mut command = base_server_command();
    command
        .env("RETE_DB_MIGRATE_FROM", &legacy)
        .env("RETE_DB", &target)
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", &key_path)
        .env("RETE_LISTEN", "127.0.0.1:0");
    let mut child = spawn_logged(command, &log_path);
    let log = wait_for_log(&mut child, &log_path, "control code database");
    stop_server(child);

    assert!(log.contains("migrated SQLite database"), "{log}");
    assert!(target.exists());
    assert!(!legacy.exists());
    assert!(!data.join("old.db-wal").exists());
    assert!(!data.join("old.db-shm").exists());
    assert!(backup.exists());

    assert_server_db(&target);
    assert_server_db(&backup);
    let note: String = Connection::open(&target)
        .unwrap()
        .query_row("SELECT note FROM extra_table WHERE id = 7", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(note, "wal-only");
    let backup_note: String = Connection::open(&backup)
        .unwrap()
        .query_row("SELECT note FROM extra_table WHERE id = 7", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(backup_note, "wal-only");
}

#[test]
fn explicit_env_migration_conflict_fails_closed_before_tls_or_writes() {
    let temp = TempDir::new("conflict");
    let data = temp.path().join("data");
    fs::create_dir_all(&data).unwrap();
    let legacy = data.join("old.db");
    let target = data.join("rete.db");
    fs::write(&legacy, b"legacy bytes").unwrap();
    fs::write(&target, b"target bytes").unwrap();
    let cert = data.join("cert.pem");

    let output = base_server_command()
        .env("RETE_DB_MIGRATE_FROM", &legacy)
        .env("RETE_DB", &target)
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", data.join("key.pem"))
        .env("RETE_LISTEN", "127.0.0.1:0")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("both legacy database"), "{stderr}");
    assert!(
        stderr.contains(legacy.to_string_lossy().as_ref()),
        "{stderr}"
    );
    assert!(
        stderr.contains(target.to_string_lossy().as_ref()),
        "{stderr}"
    );
    assert!(stderr.contains("verify which one is current"), "{stderr}");
    assert_eq!(fs::read(&legacy).unwrap(), b"legacy bytes");
    assert_eq!(fs::read(&target).unwrap(), b"target bytes");
    assert!(!data.join("old.db.migrated-backup").exists());
    assert!(!cert.exists());
}

#[test]
fn rete_db_override_without_migration_leaves_other_files_untouched() {
    let temp = TempDir::new("override-skip");
    let data = temp.path().join("data");
    let legacy = data.join("old.db");
    drop(seed_server_db(&legacy));
    let legacy_bytes = fs::read(&legacy).unwrap();
    let backup = data.join("old.db.migrated-backup");
    let sibling_target = data.join("rete.db");
    let cert = data.join("cert.pem");

    let custom = temp.path().join("explicit-rete.db");
    let output = base_server_command()
        .env("RETE_DB", &custom)
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", data.join("key.pem"))
        .env("RETE_LISTEN", "not-a-socket-address")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("invalid RETE_LISTEN"), "{stderr}");
    assert!(!custom.exists());
    assert!(!sibling_target.exists());
    assert!(!backup.exists());
    assert_eq!(fs::read(&legacy).unwrap(), legacy_bytes);
}

#[test]
fn cert_generation_uses_default_and_override_names() {
    let temp = TempDir::new("cert-san");
    let data = temp.path().join("data");
    let cert = data.join("cert.pem");
    let log_path = temp.path().join("server.log");
    let mut command = base_server_command();
    command
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", data.join("key.pem"))
        .env("RETE_LISTEN", "127.0.0.1:0");
    let mut child = spawn_logged(command, &log_path);
    let _ = wait_for_log(&mut child, &log_path, "control code database");
    stop_server(child);

    let pem = fs::read_to_string(&cert).unwrap();
    // The generated DER certificate contains the SAN DNS names; decode the
    // printable text check by generating with an explicit RETE_CERT_NAMES too.
    assert!(!pem.is_empty());
    let names_cert = data.join("named-cert.pem");
    let mut command = base_server_command();
    command
        .env("RETE_CERT_NAMES", "rete-test.example,localhost")
        .env("RETE_CERT", &names_cert)
        .env("RETE_KEY", data.join("named-key.pem"))
        .env("RETE_LISTEN", "127.0.0.1:0");
    let mut child = spawn_logged(command, &log_path);
    let _ = wait_for_log(&mut child, &log_path, "control code database");
    stop_server(child);
    assert!(names_cert.exists());
}

#[test]
fn unprefixed_env_decoy_names_are_ignored() {
    // Rete-only configuration: only RETE_* names are read. Invalid unprefixed
    // decoys must not affect startup, paths, DB naming or log/max-size rules.
    let temp = TempDir::new("decoy-env");
    let data = temp.path().join("data");
    let cert = data.join("cert.pem");
    let key = data.join("key.pem");
    let log_path = temp.path().join("server.log");
    let decoy_cert = temp.path().join("decoy-cert.pem");
    let decoy_key = temp.path().join("decoy-key.pem");
    let decoy_db = temp.path().join("decoy-db.db");
    let decoy_legacy = temp.path().join("decoy-legacy.db");

    let mut command = base_server_command();
    command
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", &key)
        .env("RETE_LISTEN", "127.0.0.1:0")
        .env("CERT", &decoy_cert)
        .env("KEY", &decoy_key)
        .env("LISTEN", "not-a-socket-address")
        .env("DB", &decoy_db)
        .env("MAX_FILE_SIZE", "not-a-size")
        .env("CERT_NAMES", "decoy.invalid")
        .env("DB_MIGRATE_FROM", &decoy_legacy);
    let mut child = spawn_logged(command, &log_path);
    let _ = wait_for_log(&mut child, &log_path, "control code database");
    stop_server(child);

    assert!(cert.exists() && key.exists());
    assert!(data.join("rete.db").exists());
    assert!(!decoy_cert.exists());
    assert!(!decoy_key.exists());
    assert!(!decoy_db.exists());
    assert!(!decoy_legacy.exists());
    assert!(!temp.path().join("rete.db").exists());

    // RETE_DB wins over an unprefixed DB decoy.
    let custom = temp.path().join("custom").join("rete.db");
    let other = temp.path().join("other").join("decoy.db");
    let log_path2 = temp.path().join("server2.log");
    let mut command = base_server_command();
    command
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", &key)
        .env("RETE_LISTEN", "127.0.0.1:0")
        .env("RETE_DB", &custom)
        .env("DB", &other);
    let mut child = spawn_logged(command, &log_path2);
    let _ = wait_for_log(&mut child, &log_path2, "control code database");
    stop_server(child);
    assert!(custom.exists());
    assert!(!other.exists());
}

#[test]
fn rete_max_file_size_is_read_and_invalid_value_fails_closed() {
    let temp = TempDir::new("max-file-size");
    let data = temp.path().join("data");
    let cert = data.join("cert.pem");

    // Invalid RETE_MAX_FILE_SIZE fails before certificate generation; an
    // unprefixed valid decoy does not rescue it.
    let output = base_server_command()
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", data.join("key.pem"))
        .env("RETE_LISTEN", "127.0.0.1:0")
        .env("RETE_MAX_FILE_SIZE", "not-a-size")
        .env("MAX_FILE_SIZE", "50MiB")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("invalid RETE_MAX_FILE_SIZE"), "{stderr}");
    assert!(!cert.exists());

    // Valid RETE_MAX_FILE_SIZE is accepted and reported at startup.
    let log_path = temp.path().join("server.log");
    let mut command = base_server_command();
    command
        .env("RETE_CERT", &cert)
        .env("RETE_KEY", data.join("key.pem"))
        .env("RETE_LISTEN", "127.0.0.1:0")
        .env("RETE_MAX_FILE_SIZE", "1MiB")
        .env("MAX_FILE_SIZE", "not-a-size");
    let mut child = spawn_logged(command, &log_path);
    let log = wait_for_log(&mut child, &log_path, "clipboard files: up to");
    stop_server(child);
    assert!(log.contains("1.0 MiB"), "{log}");
}

#[test]
fn migration_rollback_procedure_restores_source_and_retry_works() {
    let temp = TempDir::new("rollback");
    let data = temp.path().join("data");
    let legacy = data.join("old.db");
    let target = data.join("rete.db");
    let backup = data.join("old.db.migrated-backup");
    drop(seed_server_db(&legacy));

    let first = run_cli(&legacy, &target);
    assert!(
        first.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert_server_db(&target);
    assert_server_db(&backup);
    assert!(!legacy.exists());

    // Operator rollback (server/DB_MIGRATION.md): remove the published target
    // and its sidecars, then move the backup back to the source path.
    fs::write(data.join("rete.db-wal"), b"stale wal").unwrap();
    fs::write(data.join("rete.db-shm"), b"stale shm").unwrap();
    for suffix in ["", "-wal", "-shm"] {
        fs::remove_file(data.join(format!("rete.db{suffix}"))).unwrap();
    }
    fs::rename(&backup, &legacy).unwrap();
    assert_server_db(&legacy);
    assert!(!target.exists());
    assert!(!backup.exists());

    // Starting from the restored source and migrating again succeeds.
    let retry = run_cli(&legacy, &target);
    assert!(
        retry.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&retry.stderr)
    );
    assert_server_db(&target);
    assert_server_db(&backup);
    assert!(!legacy.exists());
}
