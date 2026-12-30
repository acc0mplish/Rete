use super::{Directory, File, io};
use sha2::{Digest, Sha256};
use std::ffi::{CStr, CString};
use std::os::fd::{AsRawFd, FromRawFd};
use std::process::{Command, Stdio};

pub(super) type Fingerprint = [u8; 32];

pub(super) enum Incoming {
    Signed(Fingerprint),
    #[cfg(test)]
    Marker,
}

impl Incoming {
    pub(super) fn capture(bundle: &Directory) -> Result<Self, String> {
        fingerprint(bundle).map(Self::Signed)
            .map_err(|e| format!("incoming executable fingerprint unavailable: {e}"))
    }

    pub(super) fn check(&self, bundle: &Directory) -> Result<(), String> {
        match self {
            Self::Signed(expected) => match Self::capture(bundle)? {
                Self::Signed(actual) if actual == *expected => Ok(()),
                _ => Err("incoming executable fingerprint mismatch".into()),
            },
            #[cfg(test)]
            Self::Marker => Ok(()),
        }
    }
}

fn open_at(parent: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    // The parent descriptor and C string stay alive throughout the call.
    let fd = unsafe {
        libc::openat(
            parent.as_raw_fd(),
            name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC | flags,
        )
    };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // A successful openat transfers ownership of the new descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn open_regular(parent: &File, name: &CStr) -> io::Result<File> {
    let file = open_at(parent, name, 0)?;
    if !file.metadata()?.is_file() {
        return Err(io::Error::other("expected a regular bundle file"));
    }
    Ok(file)
}

fn executable_name(contents: &File) -> io::Result<CString> {
    let plist = open_regular(contents, c"Info.plist")?;
    let out = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleExecutable", "raw", "-expect", "string", "-n", "-o", "-", "-"])
        .stdin(Stdio::from(plist))
        .output()?;
    let name = out.stdout;
    if !out.status.success()
        || name.is_empty()
        || name == b"."
        || name == b".."
        || name.contains(&b'/')
    {
        return Err(io::Error::other("invalid CFBundleExecutable basename"));
    }
    CString::new(name).map_err(io::Error::other)
}

pub(super) fn fingerprint(bundle: &Directory) -> io::Result<Fingerprint> {
    let contents = open_at(&bundle.file, c"Contents", libc::O_DIRECTORY)?;
    let macos = open_at(&contents, c"MacOS", libc::O_DIRECTORY)?;
    let name = executable_name(&contents)?;
    let mut executable = open_regular(&macos, &name)?;
    let mut digest = Sha256::new();
    io::copy(&mut executable, &mut digest)?;
    Ok(digest.finalize().into())
}
