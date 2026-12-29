use std::ffi::{CStr, CString};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const LIMIT: u64 = 1024 * 1024;
const LOG: &CStr = c"otp-display.log";
const DISPLAY: &str = "otp-display-request";
const LEGACY_HANDOFF: &str = "otp-panel-handoff";
const ATTEMPT: &str = "otp-panel-attempt";
const RECEIPT: &str = "otp-panel-receipt";
const SAFE_OPEN: libc::c_int = libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC;

pub(super) fn append(dir: &Path, seconds: u64) -> bool {
    append_event(dir, seconds, DISPLAY, || {}, || true).is_ok()
}
pub(super) fn append_panel_attempt(dir: &Path, seconds: u64) -> bool {
    append_event(dir, seconds, ATTEMPT, || {}, || true).is_ok()
}

#[cfg(rete_managed_otp_policy)]
pub(super) fn append_panel_receipt(dir: &Path, seconds: u64, confirm: impl FnMut() -> bool) -> bool {
    append_event(dir, seconds, RECEIPT, || {}, confirm).is_ok()
}
#[cfg(all(target_os = "macos", rete_managed_otp_policy))]
pub(super) fn managed_dir() -> Option<std::path::PathBuf> {
    Some(crate::config::path()?.parent()?.join("otp-audit"))
}
pub(super) fn append_record(dir: &Path, seconds: u64, on_wait: impl FnOnce()) -> io::Result<()> {
    append_event(dir, seconds, DISPLAY, on_wait, || true)
}
fn append_event(
    dir: &Path,
    seconds: u64,
    event: &str,
    on_wait: impl FnOnce(),
    mut confirm: impl FnMut() -> bool,
) -> io::Result<()> {
    static APPEND_LOCK: Mutex<()> = Mutex::new(());
    let _guard = APPEND_LOCK
        .lock()
        .map_err(|_| io::Error::other("OTP audit lock poisoned"))?;
    let invalid = || io::Error::new(io::ErrorKind::InvalidData, "invalid OTP audit storage");
    let name = CString::new(dir.file_name().ok_or_else(invalid)?.as_bytes())?;
    let parent = dir.parent().ok_or_else(invalid)?;
    let parent_path = if parent.as_os_str().is_empty() {
        Path::new(".")
    } else {
        parent
    };
    let open_parent = || {
        OpenOptions::new()
            .read(true)
            .custom_flags(SAFE_OPEN | libc::O_DIRECTORY)
            .open(parent_path)
    };
    let parent = open_parent()?;
    let pinned_parent = parent.metadata()?;
    // SAFETY: The parent descriptor and nul-terminated name are live for the call.
    if unsafe { libc::mkdirat(parent.as_raw_fd(), name.as_ptr(), 0o700) } == -1 {
        let error = io::Error::last_os_error();
        if error.kind() != io::ErrorKind::AlreadyExists {
            return Err(error);
        }
    }
    let dir = open_at(&parent, &name, libc::O_RDONLY | libc::O_DIRECTORY, 0)?;
    let metadata = dir.metadata()?;
    // SAFETY: geteuid takes no arguments and has no preconditions.
    let owner = unsafe { libc::geteuid() };
    if !metadata.is_dir() || metadata.uid() != owner || metadata.mode() & 0o7777 != 0o700 {
        return Err(invalid());
    }
    let mut log = open_at(&dir, LOG, libc::O_RDWR | libc::O_APPEND | libc::O_CREAT, 0o600)?;
    let metadata = log.metadata()?;
    if !metadata.is_file() || metadata.uid() != owner || metadata.mode() & 0o7777 != 0o600 {
        return Err(invalid());
    }
    // The lock covers validation, append and synchronization, and is released on close.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut on_wait = Some(on_wait);
    // SAFETY: The log descriptor stays open throughout each call.
    while unsafe { libc::flock(log.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == -1 {
        let error = io::Error::last_os_error();
        if !matches!(
            error.kind(),
            io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
        ) {
            return Err(error);
        }
        if error.kind() == io::ErrorKind::WouldBlock
            && let Some(notify) = on_wait.take()
        {
            notify();
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(remaining.min(Duration::from_millis(10)));
        if Instant::now() >= deadline {
            return Err(io::ErrorKind::TimedOut.into());
        }
    }
    let revalidate = |log: &File| {
        let directory = dir.metadata()?;
        let file = log.metadata()?;
        let current_parent = open_parent()?.metadata()?;
        if current_parent.dev() != pinned_parent.dev()
            || current_parent.ino() != pinned_parent.ino()
            || directory.uid() != owner
            || directory.mode() & 0o7777 != 0o700
            || file.nlink() != 1
            || file.uid() != owner
            || file.mode() & 0o7777 != 0o600
            || !same_entry(&dir, LOG, &file)?
            || !same_entry(&parent, &name, &directory)?
        {
            return Err(invalid());
        }
        Ok(file)
    };
    let metadata = revalidate(&log)?;
    let record = format!("{seconds} {event}\n");
    if metadata.len() > LIMIT - record.len() as u64 {
        return Err(invalid());
    }
    let mut existing = Vec::new();
    (&mut log).take(metadata.len()).read_to_end(&mut existing)?;
    if existing.len() as u64 != metadata.len() || !valid_records(&existing) {
        return Err(invalid());
    }
    // Authorize the audit commit before even a buffered receipt can escape.
    // The second check gates release of the provisional output after sync.
    if event == RECEIPT && !confirm() {
        return Err(invalid());
    }
    let result = (|| {
        log.write_all(record.as_bytes())?;
        log.sync_all()?;
        dir.sync_all()?;
        parent.sync_all()?;
        revalidate(&log)?;
        confirm().then_some(()).ok_or_else(invalid)
    })();
    if event == RECEIPT && result.is_err() {
        log.set_len(metadata.len())?;
        log.sync_all()?;
    }
    result
}

fn same_entry(dir: &File, name: &CStr, pinned: &std::fs::Metadata) -> io::Result<bool> {
    let mut entry = std::mem::MaybeUninit::<libc::stat>::uninit();
    // SAFETY: Both inputs remain live and fstatat initializes entry on success.
    let result = unsafe {
        libc::fstatat(
            dir.as_raw_fd(),
            name.as_ptr(),
            entry.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fstatat succeeded.
    let entry = unsafe { entry.assume_init() };
    Ok(entry.st_dev as u64 == pinned.dev() && entry.st_ino == pinned.ino())
}
fn open_at(dir: &File, name: &CStr, flags: libc::c_int, mode: libc::mode_t) -> io::Result<File> {
    // SAFETY: The directory descriptor and nul-terminated name are live for the call.
    let fd = unsafe {
        libc::openat(
            dir.as_raw_fd(),
            name.as_ptr(),
            flags | SAFE_OPEN,
            mode as libc::c_int,
        )
    };
    if fd == -1 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: openat returned a new descriptor whose ownership transfers to File.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn valid_records(bytes: &[u8]) -> bool {
    bytes.split_inclusive(|&byte| byte == b'\n').all(|line| {
        line.strip_suffix(b"\n").is_some_and(|line| {
            [DISPLAY, LEGACY_HANDOFF, ATTEMPT, RECEIPT].iter().any(|event| {
                line.strip_suffix(event.as_bytes())
                    .and_then(|prefix| prefix.strip_suffix(b" "))
                    .is_some_and(valid_seconds)
            })
        })
    })
}
fn valid_seconds(seconds: &[u8]) -> bool {
    !seconds.is_empty()
        && seconds.iter().all(u8::is_ascii_digit)
        && std::str::from_utf8(seconds).is_ok_and(|value| value.parse::<u64>().is_ok())
}
