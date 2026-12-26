//! End-to-end checks for the opt-in database migration hooks in `main`.

use rusqlite::Connection;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

const BIN: &str = env!("CARGO_BIN_EXE_airhand-server");

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!(
            "airhand-db-migrate-{label}-{}-{:016x}",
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
    let legacy = temp.path().join("airhand.db");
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
    assert!(temp.path().join("airhand.db.migrated-backup").exists());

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
        stderr.contains("usage: airhand-server --migrate-db"),
        "{stderr}"
    );
}

#[test]
fn startup_env_hook_runs_before_other_startup_work() {
    let temp = TempDir::new("env");
    let legacy = temp.path().join("airhand.db");
    let target = temp.path().join("rete.db");
    seed(&legacy);
    seed(&target);

    let output = Command::new(BIN)
        .env("AIRHAND_DB_MIGRATE_FROM", &legacy)
        .env("AIRHAND_DB", &target)
        .env("AIRHAND_CERT", temp.path().join("cert.pem"))
        .env("AIRHAND_KEY", temp.path().join("key.pem"))
        .env("AIRHAND_LISTEN", "127.0.0.1:0")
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
    let legacy = temp.path().join("missing").join("airhand.db");
    let target = temp.path().join("data").join("rete.db");

    let output = Command::new(BIN)
        .env("AIRHAND_DB_MIGRATE_FROM", &legacy)
        .env_remove("AIRHAND_DB_MIGRATE_ALLOW_EMPTY")
        .env("AIRHAND_DB", &target)
        .env("AIRHAND_CERT", temp.path().join("cert.pem"))
        .env("AIRHAND_KEY", temp.path().join("key.pem"))
        .env("AIRHAND_LISTEN", "127.0.0.1:0")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("legacy database"), "{stderr}");
    assert!(
        stderr.contains("AIRHAND_DB_MIGRATE_ALLOW_EMPTY"),
        "{stderr}"
    );
    assert!(!legacy.exists());
    assert!(!target.exists());
    assert!(!target.parent().unwrap().exists());
    assert!(!temp.path().join("cert.pem").exists());
}

#[test]
fn startup_env_hook_allows_empty_only_with_explicit_opt_in() {
    let temp = TempDir::new("env-empty");
    let legacy = temp.path().join("missing").join("airhand.db");
    let target = temp.path().join("data").join("rete.db");

    let output = Command::new(BIN)
        .env("AIRHAND_DB_MIGRATE_FROM", &legacy)
        .env("AIRHAND_DB_MIGRATE_ALLOW_EMPTY", "1")
        .env("AIRHAND_DB", &target)
        .env("AIRHAND_CERT", temp.path().join("cert.pem"))
        .env("AIRHAND_KEY", temp.path().join("key.pem"))
        .env("AIRHAND_LISTEN", "not-a-socket-address")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    // Startup proceeded past the migration hook to the later listen error.
    assert!(stderr.contains("invalid AIRHAND_LISTEN"), "{stderr}");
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
    let legacy = temp.path().join("missing").join("airhand.db");
    let target = temp.path().join("rete.db");
    seed(&target);
    let target_bytes = fs::read(&target).unwrap();

    let output = Command::new(BIN)
        .env("AIRHAND_DB_MIGRATE_FROM", &legacy)
        .env_remove("AIRHAND_DB_MIGRATE_ALLOW_EMPTY")
        .env("AIRHAND_DB", &target)
        .env("AIRHAND_CERT", temp.path().join("cert.pem"))
        .env("AIRHAND_KEY", temp.path().join("key.pem"))
        .env("AIRHAND_LISTEN", "not-a-socket-address")
        .output()
        .unwrap();
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("invalid AIRHAND_LISTEN"), "{stderr}");
    assert!(
        !stderr.contains("refusing to start with a fresh empty database"),
        "{stderr}"
    );
    assert_eq!(fs::read(&target).unwrap(), target_bytes);
}

#[test]
fn migrate_db_cli_opens_file_prefixed_path_literally() {
    let temp = TempDir::new("file-uri");
    seed(&temp.path().join("file:airhand.db"));

    let output = Command::new(BIN)
        .current_dir(temp.path())
        .arg("--migrate-db")
        .arg("file:airhand.db")
        .arg("rete.db")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(temp.path().join("rete.db").exists());
    assert!(temp.path().join("file:airhand.db.migrated-backup").exists());
    assert!(!temp.path().join("file:airhand.db").exists());

    let db = Connection::open(temp.path().join("rete.db")).unwrap();
    let code: u32 = db
        .query_row("SELECT code FROM fixed_codes", [], |row| row.get(0))
        .unwrap();
    assert_eq!(code, 123456);
}
