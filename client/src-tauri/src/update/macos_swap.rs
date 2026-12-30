use std::ffi::CString;
use std::fs::{self, DirBuilder, File};
use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::{Path, PathBuf};
use super::macos::{OLD, STAGED};

#[path = "macos_rollback.rs"]
mod macos_rollback;

#[path = "macos_verified.rs"]
mod macos_verified;
pub(super) use macos_verified::Verified;

type Identity = (u64, u64);

fn identity(path: &Path) -> io::Result<Identity> {
    let meta = path.symlink_metadata()?;
    if !meta.is_dir() {
        return Err(io::Error::other(format!("not a directory: {}", path.display())));
    }
    Ok((meta.dev(), meta.ino()))
}

fn require(path: &Path, expected: Identity) -> io::Result<()> {
    if identity(path)? == expected {
        Ok(())
    } else {
        Err(io::Error::other(format!("directory changed: {}", path.display())))
    }
}

struct Directory {
    path: PathBuf,
    file: File,
    id: Identity,
}

impl Directory {
    fn open(path: &Path) -> io::Result<Self> {
        let id = identity(path)?;
        let file = File::open(path)?;
        let meta = file.metadata()?;
        if (meta.dev(), meta.ino()) != id {
            return Err(io::Error::other("directory changed while opening"));
        }
        Ok(Self { path: path.into(), file, id })
    }

    fn check(&self) -> io::Result<()> {
        require(&self.path, self.id)
    }

    fn move_to(&self, name: &Path, dest: &Self, new_name: &Path) -> io::Result<()> {
        self.check()?;
        dest.check()?;
        let from = CString::new(name.as_os_str().as_bytes())?;
        let to = CString::new(new_name.as_os_str().as_bytes())?;
        // Both descriptors are pinned directories and both C strings live through the call.
        let status = unsafe {
            libc::renameatx_np(
                self.file.as_raw_fd(), from.as_ptr(),
                dest.file.as_raw_fd(), to.as_ptr(),
                libc::RENAME_EXCL,
            )
        };
        if status == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Step {
    MoveOld,
    Promote,
    Withdraw,
    Restore,
}

pub(super) struct Swap {
    parent: Directory,
    work: Directory,
    original: Directory,
    name: PathBuf,
    staged_name: PathBuf,
    old_name: PathBuf,
}

impl Swap {
    pub(super) fn new(app: &Path, tag: &str) -> io::Result<Self> {
        let parent = Directory::open(app.parent().ok_or_else(|| io::Error::other("no app parent"))?)?;
        let original = Directory::open(app)?;
        let name = PathBuf::from(app.file_name().ok_or_else(|| io::Error::other("no app name"))?);
        let path = parent.path.join(format!("{STAGED}{tag}"));
        DirBuilder::new().mode(0o700).create(&path)?;
        let staged_name = PathBuf::from(format!("{STAGED}{tag}.app"));
        let old_name = PathBuf::from(format!("{OLD}{tag}.app"));
        Ok(Self { parent, work: Directory::open(&path)?, original, name, staged_name, old_name })
    }

    pub(super) fn staged(&self) -> PathBuf {
        self.work.path.join(&self.staged_name)
    }

    pub(super) fn remove_empty_work(&self) {
        if self.parent.check().and_then(|()| self.work.check()).is_ok() {
            let _ = fs::remove_dir(&self.work.path);
        }
    }

    fn clean(&self, path: &Path, expected: Identity) {
        if let Err(e) = self.parent.check().and_then(|()| self.work.check())
            .and_then(|()| require(path, expected))
            .and_then(|()| fs::remove_dir_all(path))
            .and_then(|()| fs::remove_dir(&self.work.path))
        {
            tracing::warn!(path = %path.display(), %e, "update cleanup incomplete");
        }
    }
}

#[cfg(test)]
#[path = "macos_swap_tests.rs"]
mod macos_swap_tests;
#[cfg(test)]
#[path = "macos_profile_tests.rs"]
mod macos_profile_tests;

#[cfg(test)]
#[path = "macos_backup_tests.rs"]
mod macos_backup_tests;
