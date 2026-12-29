use std::fs::{self, OpenOptions, Permissions};
use std::io::Write;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt, symlink};
use std::path::Path;
use std::process::Command;
use std::sync::Barrier;
use std::thread;
use std::time::{Duration, Instant};

use super::{audit::append, audited_display};

const LOG: &str = "otp-display.log";
const LIMIT: usize = 1024 * 1024;
const RFC_SECRET: &[u8] = b"12345678901234567890";

fn audit_dir() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::set_permissions(dir.path(), Permissions::from_mode(0o700)).unwrap();
    dir
}

fn seed_log(dir: &Path, bytes: &[u8]) {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(dir.join(LOG))
        .unwrap()
        .write_all(bytes)
        .unwrap();
}

fn display_at(dir: &Path, start: u64, end: u64) -> Option<[u8; 6]> {
    let mut times = [start, end].into_iter();
    audited_display(dir, RFC_SECRET, Some("allow"), || true, || times.next()).map(|code| *code)
}

#[test]
fn append_creates_private_log_and_preserves_exact_records() {
    let dir = audit_dir();
    assert!(append(dir.path(), 0));
    assert!(append(dir.path(), u64::MAX));

    let log = dir.path().join(LOG);
    assert_eq!(fs::metadata(&log).unwrap().mode() & 0o7777, 0o600);
    assert_eq!(
        fs::read(log).unwrap(),
        b"0 otp-display-request\n18446744073709551615 otp-display-request\n"
    );
}

#[test]
fn append_rejects_insecure_directory_permissions() {
    let dir = audit_dir();
    fs::set_permissions(dir.path(), Permissions::from_mode(0o750)).unwrap();

    assert!(!append(dir.path(), 59));
    assert!(!dir.path().join(LOG).exists());
}

#[test]
fn append_and_display_reject_insecure_log_permissions() {
    let dir = audit_dir();
    let original = b"30 otp-display-request\n";
    seed_log(dir.path(), original);
    let log = dir.path().join(LOG);
    fs::set_permissions(&log, Permissions::from_mode(0o640)).unwrap();

    assert!(!append(dir.path(), 59));
    assert_eq!(display_at(dir.path(), 59, 59), None);
    assert_eq!(fs::read(log).unwrap(), original);
}

#[test]
fn append_rejects_symlinked_directory_and_log() {
    let dir = audit_dir();
    let aliases = audit_dir();
    let dir_link = aliases.path().join("linked-dir");
    symlink(dir.path(), &dir_link).unwrap();
    assert!(!append(&dir_link, 59));
    assert!(!dir.path().join(LOG).exists());

    let original = b"30 otp-display-request\n";
    seed_log(dir.path(), original);
    let log = dir.path().join(LOG);
    symlink(&log, aliases.path().join(LOG)).unwrap();
    assert!(!append(aliases.path(), 59));
    assert_eq!(fs::read(log).unwrap(), original);
}

#[test]
fn append_rejects_hard_linked_log() {
    let dir = audit_dir();
    let original = b"30 otp-display-request\n";
    seed_log(dir.path(), original);
    let log = dir.path().join(LOG);
    let alias = dir.path().join("linked-log");
    fs::hard_link(&log, &alias).unwrap();

    assert!(!append(dir.path(), 59));
    assert_eq!(fs::read(alias).unwrap(), original);
}

#[test]
fn append_rejects_incomplete_last_record() {
    let dir = audit_dir();
    let original = b"30 otp-display-request\n59 otp-display-request";
    seed_log(dir.path(), original);

    assert!(!append(dir.path(), 60));
    assert_eq!(fs::read(dir.path().join(LOG)).unwrap(), original);
}

#[test]
fn append_and_display_reject_writes_over_capacity() {
    let dir = audit_dir();
    let record = b"10000000000 otp-display-request\n";
    let full = record.repeat(LIMIT / record.len());
    assert_eq!(full.len(), LIMIT);
    seed_log(dir.path(), &full);

    assert!(!append(dir.path(), 59));
    assert_eq!(display_at(dir.path(), 59, 59), None);
    assert_eq!(fs::read(dir.path().join(LOG)).unwrap(), full);
}

#[test]
fn display_returns_rfc_code_after_logging_request() {
    let dir = audit_dir();

    assert_eq!(display_at(dir.path(), 58, 59), Some(*b"287082"));
    assert_eq!(
        fs::read(dir.path().join(LOG)).unwrap(),
        b"58 otp-display-request\n"
    );
}

#[test]
fn display_rejects_step_rollover_and_clock_reversal_after_logging() {
    for (start, end) in [(59, 60), (59, 58)] {
        let dir = audit_dir();

        assert_eq!(display_at(dir.path(), start, end), None);
        assert_eq!(
            fs::read(dir.path().join(LOG)).unwrap(),
            b"59 otp-display-request\n"
        );
    }
}

#[test]
fn append_waits_for_another_process_to_release_log() {
    const CHILD_DIR: &str = "RETE_TOTP_AUDIT_LOCK_CHILD_DIR";
    const ORIGINAL: &[u8] = b"30 otp-display-request\n";
    if let Some(dir) = std::env::var_os(CHILD_DIR) {
        let dir = Path::new(&dir);
        let log = OpenOptions::new().write(true).open(dir.join(LOG)).unwrap();
        // SAFETY: log owns the descriptor until after the contention interval.
        let result = unsafe { libc::flock(log.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        assert_eq!(result, 0, "{}", std::io::Error::last_os_error());
        fs::write(dir.join("ready"), []).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !dir.join("start").exists() {
            assert!(Instant::now() < deadline, "parent did not start append");
            thread::sleep(Duration::from_millis(5));
        }
        thread::sleep(Duration::from_millis(450));
        assert_eq!(fs::read(dir.join(LOG)).unwrap(), ORIGINAL);
        drop(log);
        return;
    }

    let dir = audit_dir();
    seed_log(dir.path(), ORIGINAL);
    let (_, module) = module_path!().split_once("::").unwrap();
    let mut child = Command::new(std::env::current_exe().unwrap())
        .arg("--exact")
        .arg(format!(
            "{module}::append_waits_for_another_process_to_release_log"
        ))
        .env(CHILD_DIR, dir.path())
        .spawn()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !dir.path().join("ready").exists() {
        if let Some(status) = child.try_wait().unwrap() {
            panic!("lock holder exited before readiness ({status})");
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            child.wait().unwrap();
            panic!("lock holder readiness timed out");
        }
        thread::sleep(Duration::from_millis(5));
    }

    let started = Instant::now();
    fs::write(dir.path().join("start"), []).unwrap();
    let appended = append(dir.path(), 59);
    let elapsed = started.elapsed();
    assert!(child.wait().unwrap().success());
    assert!(appended);
    assert!(elapsed >= Duration::from_millis(400));
    assert_eq!(
        fs::read(dir.path().join(LOG)).unwrap(),
        b"30 otp-display-request\n59 otp-display-request\n"
    );
}

#[test]
fn append_rejects_replacement_while_waiting_for_lock() {
    const CHILD_ROOT: &str = "RETE_TOTP_AUDIT_REPLACEMENT_CHILD_ROOT";
    const ORIGINAL: &[u8] = b"30 otp-display-request\n";
    const REPLACEMENT: &[u8] = b"31 otp-display-request\n";
    if let Some(root) = std::env::var_os(CHILD_ROOT) {
        let root = Path::new(&root);
        let result = super::audit::append_record(&root.join("config/audit"), 59, || {
            fs::write(root.join("waiting"), []).unwrap();
        });
        assert_eq!(result.unwrap_err().kind(), std::io::ErrorKind::InvalidData);
        return;
    }

    enum Replace {
        Log,
        Audit,
        Config,
    }
    for target in [Replace::Log, Replace::Audit, Replace::Config] {
        let temp = audit_dir();
        let root = temp.path();
        let config = root.join("config");
        fs::create_dir(&config).unwrap();
        let dir = config.join("audit");
        let create_dir = || {
            fs::create_dir(&dir).unwrap();
            fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
        };
        create_dir();
        seed_log(&dir, ORIGINAL);
        let path = dir.join(LOG);
        let log = OpenOptions::new().write(true).open(&path).unwrap();
        // SAFETY: log owns the descriptor through replacement.
        let result = unsafe { libc::flock(log.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        assert_eq!(result, 0, "{}", std::io::Error::last_os_error());

        let (_, module) = module_path!().split_once("::").unwrap();
        let mut child = Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg(format!(
                "{module}::append_rejects_replacement_while_waiting_for_lock"
            ))
            .env_clear()
            .env(CHILD_ROOT, root)
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !root.join("waiting").exists() {
            if let Some(status) = child.try_wait().unwrap() {
                panic!("appender exited before contention ({status})");
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                child.wait().unwrap();
                panic!("appender did not encounter the lock");
            }
            thread::sleep(Duration::from_millis(5));
        }

        let old = root.join("old");
        let original_path = match target {
            Replace::Log => {
                fs::rename(&path, &old).unwrap();
                old
            }
            Replace::Audit => {
                fs::rename(&dir, &old).unwrap();
                create_dir();
                old.join(LOG)
            }
            Replace::Config => {
                fs::rename(&config, &old).unwrap();
                fs::create_dir(&config).unwrap();
                create_dir();
                old.join("audit").join(LOG)
            }
        };
        seed_log(&dir, REPLACEMENT);
        drop(log);
        assert!(child.wait().unwrap().success());
        assert_eq!(fs::read(original_path).unwrap(), ORIGINAL);
        assert_eq!(fs::read(path).unwrap(), REPLACEMENT);
    }
}

#[test]
fn concurrent_appends_all_succeed_with_complete_records() {
    const WRITERS: usize = 8;
    let dir = audit_dir();
    let barrier = Barrier::new(WRITERS);

    thread::scope(|scope| {
        let mut workers = Vec::new();
        for seconds in 0..WRITERS as u64 {
            let barrier = &barrier;
            let dir = dir.path();
            workers.push(scope.spawn(move || {
                barrier.wait();
                append(dir, seconds)
            }));
        }
        for worker in workers {
            assert!(worker.join().unwrap());
        }
    });

    let log = fs::read_to_string(dir.path().join(LOG)).unwrap();
    let mut records: Vec<_> = log.split_inclusive('\n').collect();
    records.sort_unstable();
    let expected: Vec<_> = (0..WRITERS)
        .map(|seconds| format!("{seconds} otp-display-request\n"))
        .collect();
    assert_eq!(records, expected);
}
