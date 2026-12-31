//! Trust verification for the fixed official 1Password CLI binary on macOS.

#[cfg(target_os = "macos")]
const OP_PATH: &str = "/usr/local/bin/op";
#[cfg(target_os = "macos")]
const CODESIGN_PATH: &str = "/usr/bin/codesign";
#[cfg(target_os = "macos")]
const CODESIGN_REQUIREMENT: &str = "=anchor apple generic and certificate leaf[subject.OU] = \"2BUA8C4S2C\" and identifier \"com.1password.op\"";

#[cfg(target_os = "macos")]
use std::fs;
#[cfg(target_os = "macos")]
use std::os::unix::fs::MetadataExt;
#[cfg(target_os = "macos")]
use std::path::Path;
#[cfg(target_os = "macos")]
use std::process::{Command, Stdio};
#[cfg(target_os = "macos")]
use std::time::Instant;

#[cfg(target_os = "macos")]
use super::ProviderFailure;

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EntryKind {
    Directory,
    Regular,
    Symlink,
    Other,
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct EntryMetadata {
    kind: EntryKind,
    uid: u32,
    mode: u32,
}

#[cfg(target_os = "macos")]
fn read_entry(path: &Path) -> Result<EntryMetadata, ProviderFailure> {
    let metadata = fs::symlink_metadata(path).map_err(|_| ProviderFailure::Unavailable)?;
    let file_type = metadata.file_type();
    let kind = if file_type.is_symlink() {
        EntryKind::Symlink
    } else if file_type.is_dir() {
        EntryKind::Directory
    } else if file_type.is_file() {
        EntryKind::Regular
    } else {
        EntryKind::Other
    };
    Ok(EntryMetadata {
        kind,
        uid: metadata.uid(),
        mode: metadata.mode() & 0o7777,
    })
}

#[cfg(target_os = "macos")]
fn is_safe_ancestor(entry: &EntryMetadata) -> bool {
    entry.kind == EntryKind::Directory && entry.uid == 0 && entry.mode & 0o022 == 0
}

#[cfg(target_os = "macos")]
fn is_safe_cli(entry: &EntryMetadata) -> bool {
    entry.kind == EntryKind::Regular
        && entry.uid == 0
        && entry.mode & 0o022 == 0
        && entry.mode & 0o111 != 0
}

#[cfg(target_os = "macos")]
fn verify_metadata(path: &Path) -> Result<(), ProviderFailure> {
    let mut ancestors = path.ancestors();
    let file = ancestors.next().ok_or(ProviderFailure::Unavailable)?;
    for ancestor in ancestors {
        let entry = read_entry(ancestor)?;
        if !is_safe_ancestor(&entry) {
            return Err(ProviderFailure::Unavailable);
        }
    }
    let entry = read_entry(file)?;
    if !is_safe_cli(&entry) {
        return Err(ProviderFailure::Unavailable);
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn verify_codesign(path: &Path, deadline: Instant) -> Result<(), ProviderFailure> {
    if Instant::now() >= deadline {
        return Err(ProviderFailure::Unavailable);
    }
    let mut child = Command::new(CODESIGN_PATH)
        .arg("--verify")
        .arg("--strict")
        .arg("-R")
        .arg(CODESIGN_REQUIREMENT)
        .arg(path)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ProviderFailure::Unavailable)?;
    let Some(status) = super::op_process::wait_for_exit(&mut child, deadline) else {
        super::op_process::terminate(&mut child);
        return Err(ProviderFailure::Unavailable);
    };
    if status.success() {
        Ok(())
    } else {
        Err(ProviderFailure::Unavailable)
    }
}

/// Returns the fixed `op` path after metadata and code-signature verification.
#[cfg(target_os = "macos")]
pub(super) fn verified_cli(
    deadline: Instant,
) -> Result<std::path::PathBuf, super::ProviderFailure> {
    let path = Path::new(OP_PATH);
    verify_metadata(path)?;
    verify_codesign(path, deadline)?;
    Ok(path.to_path_buf())
}

/// Outside macOS the official fixed-path 1Password CLI is unavailable.
#[cfg(not(target_os = "macos"))]
pub(super) fn verified_cli(
    _deadline: std::time::Instant,
) -> Result<std::path::PathBuf, super::ProviderFailure> {
    Err(super::ProviderFailure::Unavailable)
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{
        CODESIGN_REQUIREMENT, EntryKind, EntryMetadata, ProviderFailure, is_safe_ancestor,
        is_safe_cli, verify_codesign,
    };
    use std::path::Path;
    use std::time::{Duration, Instant};

    fn deadline() -> Instant {
        Instant::now() + Duration::from_secs(10)
    }

    const SAFE_CLI: EntryMetadata = EntryMetadata {
        kind: EntryKind::Regular,
        uid: 0,
        mode: 0o755,
    };
    const SAFE_ANCESTOR: EntryMetadata = EntryMetadata {
        kind: EntryKind::Directory,
        uid: 0,
        mode: 0o755,
    };

    #[test]
    fn accepts_regular_root_owned_non_writable_executable() {
        assert!(is_safe_cli(&SAFE_CLI));
        assert!(is_safe_cli(&EntryMetadata {
            mode: 0o555,
            ..SAFE_CLI
        }));
    }

    #[test]
    fn rejects_symlink_and_non_regular_cli() {
        assert!(!is_safe_cli(&EntryMetadata {
            kind: EntryKind::Symlink,
            ..SAFE_CLI
        }));
        assert!(!is_safe_cli(&EntryMetadata {
            kind: EntryKind::Directory,
            ..SAFE_CLI
        }));
        assert!(!is_safe_cli(&EntryMetadata {
            kind: EntryKind::Other,
            ..SAFE_CLI
        }));
    }

    #[test]
    fn rejects_untrusted_cli_owner_permissions() {
        assert!(!is_safe_cli(&EntryMetadata {
            uid: 501,
            ..SAFE_CLI
        }));
        assert!(!is_safe_cli(&EntryMetadata {
            mode: 0o775,
            ..SAFE_CLI
        }));
        assert!(!is_safe_cli(&EntryMetadata {
            mode: 0o757,
            ..SAFE_CLI
        }));
        assert!(!is_safe_cli(&EntryMetadata {
            mode: 0o644,
            ..SAFE_CLI
        }));
        assert!(!is_safe_cli(&EntryMetadata {
            mode: 0o000,
            ..SAFE_CLI
        }));
    }

    #[test]
    fn accepts_safe_root_owned_directory_ancestor() {
        assert!(is_safe_ancestor(&SAFE_ANCESTOR));
        assert!(is_safe_ancestor(&EntryMetadata {
            mode: 0o555,
            ..SAFE_ANCESTOR
        }));
    }

    #[test]
    fn rejects_unsafe_ancestors() {
        assert!(!is_safe_ancestor(&EntryMetadata {
            kind: EntryKind::Symlink,
            ..SAFE_ANCESTOR
        }));
        assert!(!is_safe_ancestor(&EntryMetadata {
            kind: EntryKind::Regular,
            ..SAFE_ANCESTOR
        }));
        assert!(!is_safe_ancestor(&EntryMetadata {
            kind: EntryKind::Other,
            ..SAFE_ANCESTOR
        }));
        assert!(!is_safe_ancestor(&EntryMetadata {
            uid: 501,
            ..SAFE_ANCESTOR
        }));
        assert!(!is_safe_ancestor(&EntryMetadata {
            mode: 0o775,
            ..SAFE_ANCESTOR
        }));
        assert!(!is_safe_ancestor(&EntryMetadata {
            mode: 0o757,
            ..SAFE_ANCESTOR
        }));
    }

    #[test]
    fn requirement_binds_apple_anchor_team_and_binary_identifier() {
        assert_eq!(
            CODESIGN_REQUIREMENT,
            "=anchor apple generic and certificate leaf[subject.OU] = \"2BUA8C4S2C\" and identifier \"com.1password.op\""
        );
    }

    #[test]
    fn codesign_refuses_unrelated_apple_signed_binary() {
        assert_eq!(
            verify_codesign(Path::new("/usr/bin/false"), deadline()),
            Err(ProviderFailure::Unavailable)
        );
    }

    #[test]
    fn codesign_rejects_expired_deadline_before_spawn() {
        let expired = Instant::now()
            .checked_sub(Duration::from_secs(1))
            .unwrap_or_else(Instant::now);
        assert_eq!(
            verify_codesign(Path::new("/usr/bin/false"), expired),
            Err(ProviderFailure::Unavailable)
        );
    }

    #[test]
    #[ignore = "requires RETE_TEST_SIGNED_OP"]
    fn codesign_accepts_configured_official_cli_without_invoking_it() {
        let path = std::env::var_os("RETE_TEST_SIGNED_OP")
            .expect("RETE_TEST_SIGNED_OP must be set for this ignored test");
        assert_eq!(verify_codesign(Path::new(&path), deadline()), Ok(()));
    }
}
