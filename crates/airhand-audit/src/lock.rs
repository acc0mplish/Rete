//! `audit.lock` writer serialization and stale-lock recovery.
//!
//! The lock is an exclusively created file beside the audit log. Its contents
//! record the holder PID, start time and a unique token. A lock older than
//! 60 seconds whose holder process is no longer alive is stale and may be
//! removed by a waiter.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::error::AuditError;
use crate::paths::enforce_file_permissions;

/// A lock older than this many seconds whose process has exited is stale.
pub const STALE_LOCK_AFTER_SECS: u64 = 60;
/// Default wait before reporting [`AuditError::LockBusy`].
pub const DEFAULT_LOCK_TIMEOUT: Duration = Duration::from_secs(2);
/// Poll interval while another live writer holds the lock.
const RETRY_DELAY: Duration = Duration::from_millis(2);

static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Exclusive `audit.lock` guard. Removing the file on drop releases the lock.
#[derive(Debug)]
pub struct AuditLock {
    path: PathBuf,
    token: String,
}

impl AuditLock {
    /// Acquires `audit.lock` beside `log_path`.
    pub fn acquire(log_path: &Path) -> Result<Self, AuditError> {
        Self::acquire_with_timeout(log_path, DEFAULT_LOCK_TIMEOUT)
    }

    /// Acquires `audit.lock` beside `log_path`, waiting at most `timeout`.
    pub fn acquire_with_timeout(log_path: &Path, timeout: Duration) -> Result<Self, AuditError> {
        let path = crate::paths::audit_lock_path(log_path);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let deadline = Instant::now() + timeout;
        loop {
            let token = next_token();
            let started_at = now_unix_secs();
            match create_lock_file(&path, started_at, &token) {
                Ok(()) => {
                    return Ok(Self { path, token });
                }
                Err(AuditError::Io(error)) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    if let Some(stale_contents) = stale_lock_contents(&path) {
                        // Re-check the file contents just before removing it so a
                        // fresh lock created by another waiter is not stolen.
                        let current = fs::read_to_string(&path).unwrap_or_default();
                        if current == stale_contents {
                            match fs::remove_file(&path) {
                                Ok(()) => continue,
                                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                                    continue;
                                }
                                Err(error) => return Err(AuditError::Io(error)),
                            }
                        }
                    }
                    if Instant::now() >= deadline {
                        return Err(AuditError::LockBusy);
                    }
                    std::thread::sleep(RETRY_DELAY);
                }
                Err(error) => return Err(error),
            }
        }
    }

    /// Returns the lock file path.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for AuditLock {
    fn drop(&mut self) {
        if let Ok(contents) = fs::read_to_string(&self.path)
            && lock_token(&contents).as_deref() == Some(self.token.as_str())
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn create_lock_file(path: &Path, started_at: u64, token: &str) -> Result<(), AuditError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(AuditError::Io)?;
    let contents = format!(
        "pid={}\nstarted_at={started_at}\ntoken={token}\n",
        std::process::id()
    );
    file.write_all(contents.as_bytes())
        .map_err(AuditError::Io)?;
    file.sync_data().map_err(AuditError::Io)?;
    drop(file);
    enforce_file_permissions(path)?;
    Ok(())
}

fn next_token() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let counter = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
    format!("{}-{nanos:x}-{counter}", std::process::id())
}

fn lock_pid(contents: &str) -> Option<u32> {
    contents.lines().find_map(|line| {
        line.strip_prefix("pid=")
            .and_then(|value| value.trim().parse::<u32>().ok())
    })
}

fn lock_started_at(contents: &str) -> Option<u64> {
    contents.lines().find_map(|line| {
        line.strip_prefix("started_at=")
            .and_then(|value| value.trim().parse::<u64>().ok())
    })
}

fn lock_token(contents: &str) -> Option<String> {
    contents.lines().find_map(|line| {
        line.strip_prefix("token=")
            .map(|value| value.trim().to_owned())
    })
}

fn stale_lock_contents(path: &Path) -> Option<String> {
    let now = now_unix_secs();
    let contents = fs::read_to_string(path).unwrap_or_default();
    let started_at = lock_started_at(&contents).or_else(|| {
        fs::metadata(path)
            .ok()
            .and_then(|metadata| metadata.modified().ok())
            .and_then(|modified| modified.duration_since(UNIX_EPOCH).ok())
            .map(|duration| duration.as_secs())
    });
    let started_at = started_at?;
    let age = now.saturating_sub(started_at);
    if age < STALE_LOCK_AFTER_SECS {
        return None;
    }
    let dead_or_unknown = match lock_pid(&contents) {
        Some(pid) => !process_alive(pid),
        // A lock file with an old timestamp and no readable holder PID cannot
        // belong to a live writer following this protocol.
        None => true,
    };
    dead_or_unknown.then_some(contents)
}

/// Returns whether `pid` currently exists as a process.
#[cfg(unix)]
pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let Ok(pid) = i32::try_from(pid) else {
        return false;
    };
    // Signal 0 only checks for existence and permission.
    let result = unsafe { libc::kill(pid, 0) };
    if result == 0 {
        return true;
    }
    let error = std::io::Error::last_os_error();
    !matches!(error.raw_os_error(), Some(code) if code == libc::ESRCH)
}

/// Returns whether `pid` currently exists as a process on Windows.
#[cfg(windows)]
pub fn process_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    use std::ffi::c_void;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    const ERROR_ACCESS_DENIED: u32 = 5;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(desired_access: u32, inherit_handle: i32, process_id: u32) -> *mut c_void;
        fn GetExitCodeProcess(process: *mut c_void, exit_code: *mut u32) -> i32;
        fn CloseHandle(object: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return GetLastError() == ERROR_ACCESS_DENIED;
        }
        let mut exit_code = 0u32;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

/// Conservative fallback on platforms without a process probe.
#[cfg(not(any(unix, windows)))]
pub fn process_alive(pid: u32) -> bool {
    pid != 0
}

/// Current Unix time in seconds.
pub fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "airhand-audit-lock-{name}-{}-{}",
                std::process::id(),
                next_token()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn dead_pid() -> u32 {
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        let _ = child.wait();
        pid
    }

    fn write_manual_lock(path: &Path, pid: u32, started_at: u64, token: &str) {
        fs::write(
            path,
            format!("pid={pid}\nstarted_at={started_at}\ntoken={token}\n"),
        )
        .unwrap();
    }

    #[test]
    fn acquire_and_drop_remove_lock_file() {
        let temp = TempDir::new("basic");
        let log = temp.0.join("audit.log");
        let guard = AuditLock::acquire(&log).unwrap();
        assert!(temp.0.join("audit.lock").exists());
        assert!(path_is_private_for_test(&temp.0.join("audit.lock")));
        drop(guard);
        assert!(!temp.0.join("audit.lock").exists());
    }

    fn path_is_private_for_test(path: &Path) -> bool {
        crate::paths::path_is_private(path).unwrap()
    }

    #[test]
    fn fresh_lock_with_live_pid_blocks_until_timeout() {
        let temp = TempDir::new("busy");
        let log = temp.0.join("audit.log");
        let lock_path = crate::paths::audit_lock_path(&log);
        write_manual_lock(&lock_path, std::process::id(), now_unix_secs(), "other");
        let error = AuditLock::acquire_with_timeout(&log, Duration::from_millis(20)).unwrap_err();
        assert!(matches!(error, AuditError::LockBusy));
        assert!(lock_path.exists(), "live lock must not be removed");
    }

    #[test]
    fn old_lock_with_dead_pid_is_reclaimed() {
        let temp = TempDir::new("stale-dead");
        let log = temp.0.join("audit.log");
        let lock_path = crate::paths::audit_lock_path(&log);
        let pid = dead_pid();
        write_manual_lock(
            &lock_path,
            pid,
            now_unix_secs() - STALE_LOCK_AFTER_SECS - 1,
            "stale",
        );
        let guard = AuditLock::acquire_with_timeout(&log, Duration::from_millis(200)).unwrap();
        assert!(lock_path.exists());
        let contents = fs::read_to_string(&lock_path).unwrap();
        assert_eq!(lock_pid(&contents), Some(std::process::id()));
        drop(guard);
    }

    #[test]
    fn fresh_lock_with_dead_pid_is_not_stolen() {
        let temp = TempDir::new("fresh-dead");
        let log = temp.0.join("audit.log");
        let lock_path = crate::paths::audit_lock_path(&log);
        let pid = dead_pid();
        write_manual_lock(&lock_path, pid, now_unix_secs() - 5, "fresh");
        let error = AuditLock::acquire_with_timeout(&log, Duration::from_millis(20)).unwrap_err();
        assert!(matches!(error, AuditError::LockBusy));
        assert!(lock_path.exists());
    }

    #[test]
    fn old_lock_with_live_pid_is_not_stolen() {
        let temp = TempDir::new("old-live");
        let log = temp.0.join("audit.log");
        let lock_path = crate::paths::audit_lock_path(&log);
        write_manual_lock(
            &lock_path,
            std::process::id(),
            now_unix_secs() - STALE_LOCK_AFTER_SECS - 100,
            "live-old",
        );
        let error = AuditLock::acquire_with_timeout(&log, Duration::from_millis(20)).unwrap_err();
        assert!(matches!(error, AuditError::LockBusy));
        assert!(lock_path.exists());
    }
}
