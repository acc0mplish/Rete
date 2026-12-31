//! Trust verification for fixed official CLI binaries on macOS.

#[cfg(feature = "vault-one-password")]
const OP_PATH: &str = "/usr/local/bin/op";
#[cfg(feature = "vault-one-password")]
const OP_CODESIGN_REQUIREMENT: &str = "=anchor apple generic and certificate leaf[subject.OU] = \"2BUA8C4S2C\" and identifier \"com.1password.op\"";
#[cfg(feature = "vault-bitwarden")]
const BW_PATH: &str = "/usr/local/bin/bw";
#[cfg(feature = "vault-bitwarden")]
const BW_CODESIGN_REQUIREMENT: &str =
    "=anchor apple generic and certificate leaf[subject.OU] = \"LTZ2PFU5D6\" and identifier \"bw\"";

const CODESIGN_PATH: &str = "/usr/bin/codesign";

use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

use super::ProviderFailure;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum EntryKind {
    Directory,
    Regular,
    Symlink,
    Other,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct EntryMetadata {
    kind: EntryKind,
    uid: u32,
    mode: u32,
}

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

fn is_safe_ancestor(entry: &EntryMetadata) -> bool {
    entry.kind == EntryKind::Directory && entry.uid == 0 && entry.mode & 0o022 == 0
}

fn is_safe_cli(entry: &EntryMetadata) -> bool {
    entry.kind == EntryKind::Regular
        && entry.uid == 0
        && entry.mode & 0o022 == 0
        && entry.mode & 0o111 != 0
}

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

fn verify_codesign(
    path: &Path,
    requirement: &str,
    deadline: Instant,
) -> Result<(), ProviderFailure> {
    if Instant::now() >= deadline {
        return Err(ProviderFailure::Unavailable);
    }
    let mut child = Command::new(CODESIGN_PATH)
        .arg("--verify")
        .arg("--strict")
        .arg("-R")
        .arg(requirement)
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

fn verify_fixed_cli(
    fixed: &str,
    requirement: &str,
    deadline: Instant,
) -> Result<PathBuf, ProviderFailure> {
    let path = Path::new(fixed);
    verify_metadata(path)?;
    verify_codesign(path, requirement, deadline)?;
    Ok(path.to_path_buf())
}

/// Returns the fixed `op` path after metadata and code-signature verification.
#[cfg(feature = "vault-one-password")]
pub(super) fn verified_cli(deadline: Instant) -> Result<PathBuf, ProviderFailure> {
    verify_fixed_cli(OP_PATH, OP_CODESIGN_REQUIREMENT, deadline)
}

/// Returns the fixed `bw` path after metadata and code-signature verification.
#[cfg(feature = "vault-bitwarden")]
pub(super) fn verified_bw_cli(deadline: Instant) -> Result<PathBuf, ProviderFailure> {
    verify_fixed_cli(BW_PATH, BW_CODESIGN_REQUIREMENT, deadline)
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "vault-bitwarden")]
    use super::BW_CODESIGN_REQUIREMENT;
    #[cfg(feature = "vault-one-password")]
    use super::OP_CODESIGN_REQUIREMENT;
    use super::{
        EntryKind, EntryMetadata, ProviderFailure, is_safe_ancestor, is_safe_cli, verify_codesign,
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

    #[cfg(feature = "vault-one-password")]
    #[test]
    fn op_requirement_binds_apple_anchor_team_and_binary_identifier() {
        assert_eq!(
            OP_CODESIGN_REQUIREMENT,
            "=anchor apple generic and certificate leaf[subject.OU] = \"2BUA8C4S2C\" and identifier \"com.1password.op\""
        );
    }

    #[cfg(feature = "vault-bitwarden")]
    #[test]
    fn bw_requirement_binds_apple_anchor_team_and_binary_identifier() {
        assert_eq!(
            BW_CODESIGN_REQUIREMENT,
            "=anchor apple generic and certificate leaf[subject.OU] = \"LTZ2PFU5D6\" and identifier \"bw\""
        );
    }

    #[test]
    fn codesign_refuses_unrelated_apple_signed_binary() {
        #[cfg(feature = "vault-one-password")]
        assert_eq!(
            verify_codesign(
                Path::new("/usr/bin/false"),
                OP_CODESIGN_REQUIREMENT,
                deadline()
            ),
            Err(ProviderFailure::Unavailable)
        );
        #[cfg(feature = "vault-bitwarden")]
        assert_eq!(
            verify_codesign(
                Path::new("/usr/bin/false"),
                BW_CODESIGN_REQUIREMENT,
                deadline()
            ),
            Err(ProviderFailure::Unavailable)
        );
    }

    #[test]
    fn codesign_rejects_expired_deadline_before_spawn() {
        let expired = Instant::now()
            .checked_sub(Duration::from_secs(1))
            .unwrap_or_else(Instant::now);
        assert_eq!(
            verify_codesign(
                Path::new("/usr/bin/false"),
                "=anchor apple generic",
                expired
            ),
            Err(ProviderFailure::Unavailable)
        );
    }

    #[cfg(feature = "vault-one-password")]
    #[test]
    #[ignore = "requires RETE_TEST_SIGNED_OP"]
    fn codesign_accepts_configured_official_op_cli_without_invoking_it() {
        let path = std::env::var_os("RETE_TEST_SIGNED_OP")
            .expect("RETE_TEST_SIGNED_OP must be set for this ignored test");
        assert_eq!(
            verify_codesign(Path::new(&path), OP_CODESIGN_REQUIREMENT, deadline()),
            Ok(())
        );
    }

    #[cfg(feature = "vault-bitwarden")]
    #[test]
    #[ignore = "requires RETE_TEST_SIGNED_BW"]
    fn codesign_accepts_configured_official_bw_cli_without_invoking_it() {
        let path = std::env::var_os("RETE_TEST_SIGNED_BW")
            .expect("RETE_TEST_SIGNED_BW must be set for this ignored test");
        assert_eq!(
            verify_codesign(Path::new(&path), BW_CODESIGN_REQUIREMENT, deadline()),
            Ok(())
        );
    }
}
