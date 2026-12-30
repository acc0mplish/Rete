//! Per-module OS lock that keeps migrations exclusive across loaders and processes.

use std::fs::{self, DirBuilder, File, OpenOptions, TryLockError};
#[cfg(not(windows))]
use std::fs::Metadata;
use std::io;
use std::path::{Path, PathBuf};

use rete_module::manifest::ModuleId;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt as _, OpenOptionsExt as _};

const LOCK_DIR: &str = ".migration-locks";

#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
#[cfg(windows)]
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
#[cfg(windows)]
const LOCK_SHARE_MODE: u32 = 0x1 | 0x2; // FILE_SHARE_READ | FILE_SHARE_WRITE

pub(super) fn acquire(root: &Path, module: &ModuleId) -> Result<File, String> {
    if !module.is_valid_format() {
        return Err(format!("invalid module id for migration lock: {}", module.as_str()));
    }
    let path = ensure_lock_dir(root)?.join(format!("{}.lock", module.as_str()));
    let file = open_lock_file(&path)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(TryLockError::WouldBlock) => Err(format!("migration already running for {}", module.as_str())),
        Err(TryLockError::Error(e)) => Err(format!("could not lock {}: {e}", path.display())),
    }
}

fn ensure_lock_dir(root: &Path) -> Result<PathBuf, String> {
    ensure_real_dir(root, true)?;
    let dir = root.join(LOCK_DIR);
    ensure_real_dir(&dir, false)?;
    Ok(dir)
}

fn ensure_real_dir(path: &Path, recursive: bool) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(_) => return validate_dir(path),
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("cannot inspect {}: {e}", path.display())),
    }
    let mut builder = DirBuilder::new();
    builder.recursive(recursive);
    #[cfg(unix)]
    builder.mode(0o700);
    match builder.create(path) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("cannot create {}: {e}", path.display())),
    }
    validate_dir(path)
}

#[cfg(windows)]
fn validate_dir(path: &Path) -> Result<(), String> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .share_mode(LOCK_SHARE_MODE)
        .open(path)
        .map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    let m = file.metadata()
        .map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || !m.file_type().is_dir() {
        return Err(format!("{} is not a real directory", path.display()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn validate_dir(path: &Path) -> Result<(), String> {
    let m = fs::symlink_metadata(path)
        .map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    if m.file_type().is_dir() && !m.file_type().is_symlink() {
        Ok(())
    } else {
        Err(format!("{} is not a real directory", path.display()))
    }
}

fn open_lock_file(path: &Path) -> Result<File, String> {
    let mut create = OpenOptions::new();
    create.read(true).write(true).create_new(true);
    #[cfg(unix)]
    create.mode(0o600);
    #[cfg(windows)]
    create.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).share_mode(LOCK_SHARE_MODE);
    match create.open(path) {
        Ok(file) => {
            #[cfg(windows)]
            validate_open_lock_file(path, &file)?;
            Ok(file)
        }
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => open_existing_lock_file(path),
        Err(e) => Err(format!("cannot create {}: {e}", path.display())),
    }
}

#[cfg(windows)]
fn open_existing_lock_file(path: &Path) -> Result<File, String> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .share_mode(LOCK_SHARE_MODE)
        .open(path)
        .map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    validate_open_lock_file(path, &file)?;
    Ok(file)
}

#[cfg(windows)]
fn validate_open_lock_file(path: &Path, file: &File) -> Result<(), String> {
    let m = file.metadata()
        .map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 || !m.file_type().is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    Ok(())
}

#[cfg(not(windows))]
fn open_existing_lock_file(path: &Path) -> Result<File, String> {
    let before = fs::symlink_metadata(path)
        .map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    if before.file_type().is_symlink() || !before.file_type().is_file() {
        return Err(format!("{} is not a regular file", path.display()));
    }
    let file = OpenOptions::new().read(true).write(true).open(path)
        .map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    let opened = file.metadata().map_err(|e| format!("cannot inspect {}: {e}", path.display()))?;
    if opened.is_file() && same_file(&before, &opened) { Ok(file) }
    else { Err(format!("{} changed while opening", path.display())) }
}

#[cfg(unix)]
fn same_file(a: &Metadata, b: &Metadata) -> bool { a.dev() == b.dev() && a.ino() == b.ino() }
#[cfg(not(any(unix, windows)))]
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    a.len() == b.len() && a.modified().ok() == b.modified().ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    struct TempRoot(PathBuf);

    impl TempRoot {
        fn new(label: &str) -> Self {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let seq = NEXT.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "rete-migration-lock-{label}-{}-{nonce}-{seq}",
                std::process::id()
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempRoot {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn lock_path(root: &Path, module: &str) -> PathBuf {
        root.join(LOCK_DIR).join(format!("{module}.lock"))
    }

    #[test]
    fn contention_drop_and_reacquisition_preserve_lock_file() {
        let root = TempRoot::new("contention");
        let module = ModuleId::new("terminal");
        let path = lock_path(&root.0, "terminal");

        let guard = acquire(&root.0, &module).unwrap();
        assert!(acquire(&root.0, &module).is_err());
        assert!(path.is_file());
        drop(guard);

        fs::write(&path, b"sentinel").unwrap();
        let guard = acquire(&root.0, &module).unwrap();
        assert!(acquire(&root.0, &module).is_err());
        drop(guard);
        assert_eq!(fs::read(&path).unwrap(), b"sentinel");
        assert!(path.is_file());
    }

    #[test]
    fn different_modules_lock_independently() {
        let root = TempRoot::new("independent");
        let first = ModuleId::new("terminal");
        let second = ModuleId::new("display.privacy");

        let first_guard = acquire(&root.0, &first).unwrap();
        let second_guard = acquire(&root.0, &second).unwrap();
        assert!(lock_path(&root.0, "terminal").is_file());
        assert!(lock_path(&root.0, "display.privacy").is_file());
        drop(second_guard);
        drop(first_guard);

        let first_again = acquire(&root.0, &first).unwrap();
        let second_again = acquire(&root.0, &second).unwrap();
        drop((first_again, second_again));
    }

    #[test]
    fn creates_missing_module_root_and_lock_dir() {
        let temp = TempRoot::new("missing-root");
        let root = temp.0.join("some").join("new").join("root");
        assert!(!root.exists());

        let module = ModuleId::new("terminal");
        let guard = acquire(&root, &module).unwrap();
        assert!(root.is_dir());
        let lock_dir = root.join(LOCK_DIR);
        assert!(lock_dir.is_dir());
        assert!(lock_dir.join("terminal.lock").is_file());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let ancestors = [temp.0.join("some"), temp.0.join("some").join("new")];
            for dir in ancestors.iter().chain([root.clone(), lock_dir.clone()].iter()) {
                let mode = fs::metadata(dir).unwrap().permissions().mode();
                assert_eq!(mode & 0o077, 0, "{} is accessible to group/other", dir.display());
            }
        }
        drop(guard);
    }

    #[test]
    fn rejects_non_directory_module_root() {
        let temp = TempRoot::new("root-file");
        let root = temp.0.join("module-root");
        fs::write(&root, b"not a directory").unwrap();
        assert!(acquire(&root, &ModuleId::new("terminal")).is_err());
    }

    #[test]
    fn rejects_invalid_module_id() {
        let root = TempRoot::new("invalid-id");
        assert!(acquire(&root.0, &ModuleId::new("../escape")).is_err());
    }

    #[test]
    fn rejects_non_directory_lock_parent() {
        let root = TempRoot::new("parent-file");
        fs::write(root.0.join(LOCK_DIR), b"not a directory").unwrap();
        assert!(acquire(&root.0, &ModuleId::new("terminal")).is_err());
    }

    #[test]
    fn rejects_non_regular_lock_file() {
        let root = TempRoot::new("lock-directory");
        fs::create_dir_all(lock_path(&root.0, "terminal")).unwrap();
        assert!(acquire(&root.0, &ModuleId::new("terminal")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlink_lock_parent_and_file() {
        use std::os::unix::fs::symlink;

        let root = TempRoot::new("symlink-parent");
        let target_dir = root.0.join("real-locks");
        fs::create_dir(&target_dir).unwrap();
        symlink(&target_dir, root.0.join(LOCK_DIR)).unwrap();
        assert!(acquire(&root.0, &ModuleId::new("terminal")).is_err());

        let temp = TempRoot::new("symlink-root");
        let real_root = temp.0.join("real-root");
        fs::create_dir(&real_root).unwrap();
        let linked_root = temp.0.join("linked-root");
        symlink(&real_root, &linked_root).unwrap();
        assert!(acquire(&linked_root, &ModuleId::new("terminal")).is_err());
        assert!(!real_root.join(LOCK_DIR).exists());

        let root = TempRoot::new("symlink-file");
        let module = ModuleId::new("terminal");
        fs::create_dir(root.0.join(LOCK_DIR)).unwrap();
        let target = root.0.join("target");
        fs::write(&target, b"target").unwrap();
        symlink(&target, lock_path(&root.0, "terminal")).unwrap();
        assert!(acquire(&root.0, &module).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"target");
    }
}
