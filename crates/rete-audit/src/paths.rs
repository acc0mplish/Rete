//! Frozen storage path and permission rules for the local audit log.
//!
//! Default paths use `rete` directories (D3 decision A):
//!
//! * Windows system: `%ProgramData%\rete\audit.log` (SYSTEM and
//!   Administrators only).
//! * macOS system: `/Library/Application Support/rete/audit.log`.
//! * Linux system: `/var/lib/rete/audit.log` (0600).
//! * User profile execution: `<OS user data directory>/rete/audit.log`
//!   (0600). Windows user data is `%APPDATA%`; macOS is
//!   `~/Library/Application Support`; Linux is `$XDG_DATA_HOME` or
//!   `~/.local/share`.
//!
//! The legacy `airhand` directory is the sibling using the same roots and file
//! names ([`resolve_legacy_audit_log_path`]). [`ensure_default_audit_storage`]
//! performs the one-time automatic migration from legacy `airhand` storage to
//! the new `rete` path before preparing storage: legacy `audit.log` and
//! `grants.log` are moved only after the destination is durable and verified,
//! both sets existing fails closed with [`AuditError::MigrationConflict`],
//! corrupt legacy data fails closed, and lock handling follows the migration
//! helper semantics. The legacy directory itself is left in place (it may hold
//! unrelated files). Explicit-path callers use [`prepare_audit_storage`]
//! directly and never trigger automatic migration.
//!
//! The lock file is always `audit.lock` beside the log file. Unix enforcement
//! applies 0700 to the storage directory and 0600 to the log, lock and grant
//! ledger files. Windows ACL installation (SYSTEM plus Administrators for the
//! system path, current user for the user path) is specified here for the
//! installer/server boundary; the Unix modes are enforced and tested directly.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use crate::error::AuditError;
use crate::migrate::{ConflictPolicy, MigrationMode, MigrationOptions, migrate_audit_storage};

/// Operating system whose frozen path rule is being resolved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditPlatform {
    /// Windows path rules.
    Windows,
    /// macOS path rules.
    MacOs,
    /// Linux path rules.
    Linux,
}

/// Execution scope selecting the system or user-profile storage path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditScope {
    /// System service / installer scope.
    System,
    /// User-profile process scope.
    UserProfile,
}

/// Environment roots supplied to path resolution.
///
/// `program_data` is `%ProgramData%` on Windows. `user_data` is the OS user
/// data directory (`%APPDATA%` on Windows, `~/Library/Application Support` on
/// macOS, `$XDG_DATA_HOME` or `~/.local/share` on Linux).
#[derive(Clone, Copy, Debug, Default)]
pub struct PathRoots<'a> {
    /// Windows `%ProgramData%`.
    pub program_data: Option<&'a Path>,
    /// OS user data directory.
    pub user_data: Option<&'a Path>,
}

/// Frozen Windows access scope.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WindowsAccess {
    /// Only SYSTEM and Administrators may access the storage path.
    SystemAndAdministratorsOnly,
    /// Only the current logged-in user may access the storage path.
    CurrentUserOnly,
}

/// Frozen permission specification for audit storage.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PermissionSpec {
    /// Unix directory mode.
    pub directory_mode: u32,
    /// Unix file mode for `audit.log`, `audit.lock` and `grants.log`.
    pub file_mode: u32,
    /// Windows access scope.
    pub windows_access: WindowsAccess,
}

/// Returns the frozen permission specification for `scope`.
pub const fn permission_spec(scope: AuditScope) -> PermissionSpec {
    let windows_access = match scope {
        AuditScope::System => WindowsAccess::SystemAndAdministratorsOnly,
        AuditScope::UserProfile => WindowsAccess::CurrentUserOnly,
    };
    PermissionSpec {
        directory_mode: 0o700,
        file_mode: 0o600,
        windows_access,
    }
}

const DEFAULT_AUDIT_DIRECTORY: &str = "rete";
const LEGACY_AUDIT_DIRECTORY: &str = "airhand";

fn resolve_audit_log_path_in(
    platform: AuditPlatform,
    scope: AuditScope,
    roots: &PathRoots<'_>,
    directory_name: &str,
) -> Result<PathBuf, AuditError> {
    match (platform, scope) {
        (AuditPlatform::Windows, AuditScope::System) => roots
            .program_data
            .map(|base| base.join(directory_name).join("audit.log"))
            .ok_or_else(|| AuditError::Path("missing %ProgramData% root".to_owned())),
        (AuditPlatform::Windows, AuditScope::UserProfile) => roots
            .user_data
            .map(|base| base.join(directory_name).join("audit.log"))
            .ok_or_else(|| AuditError::Path("missing %APPDATA% user data root".to_owned())),
        (AuditPlatform::MacOs, AuditScope::System) => Ok(PathBuf::from(format!(
            "/Library/Application Support/{directory_name}/audit.log"
        ))),
        (AuditPlatform::MacOs, AuditScope::UserProfile) => roots
            .user_data
            .map(|base| base.join(directory_name).join("audit.log"))
            .ok_or_else(|| AuditError::Path("missing macOS user data root".to_owned())),
        (AuditPlatform::Linux, AuditScope::System) => Ok(PathBuf::from(format!(
            "/var/lib/{directory_name}/audit.log"
        ))),
        (AuditPlatform::Linux, AuditScope::UserProfile) => roots
            .user_data
            .map(|base| base.join(directory_name).join("audit.log"))
            .ok_or_else(|| AuditError::Path("missing Linux user data root".to_owned())),
    }
}

/// Resolves the frozen default (`rete`) audit log path for a platform and
/// scope.
///
/// This resolver is pure and has no filesystem side effects.
pub fn resolve_audit_log_path(
    platform: AuditPlatform,
    scope: AuditScope,
    roots: &PathRoots<'_>,
) -> Result<PathBuf, AuditError> {
    resolve_audit_log_path_in(platform, scope, roots, DEFAULT_AUDIT_DIRECTORY)
}

/// Resolves the legacy (`airhand`) audit log path for the same platform,
/// scope and roots.
///
/// Automatic default-path migration treats this sibling path as the legacy
/// source for [`resolve_audit_log_path`].
pub fn resolve_legacy_audit_log_path(
    platform: AuditPlatform,
    scope: AuditScope,
    roots: &PathRoots<'_>,
) -> Result<PathBuf, AuditError> {
    resolve_audit_log_path_in(platform, scope, roots, LEGACY_AUDIT_DIRECTORY)
}

/// Returns the frozen lock path beside the audit log file.
pub fn audit_lock_path(log_path: &Path) -> PathBuf {
    log_path.with_file_name("audit.lock")
}

/// Returns the grant consumption ledger path beside the audit log file.
pub fn grant_ledger_path(log_path: &Path) -> PathBuf {
    log_path.with_file_name("grants.log")
}

/// Returns the current platform.
pub const fn current_platform() -> AuditPlatform {
    #[cfg(target_os = "windows")]
    {
        AuditPlatform::Windows
    }
    #[cfg(target_os = "macos")]
    {
        AuditPlatform::MacOs
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        AuditPlatform::Linux
    }
}

struct OwnedPathRoots {
    program_data: Option<PathBuf>,
    user_data: Option<PathBuf>,
}

impl OwnedPathRoots {
    fn for_current_environment(platform: AuditPlatform) -> Self {
        Self {
            program_data: std::env::var_os("ProgramData").map(PathBuf::from),
            user_data: user_data_root(platform),
        }
    }

    fn as_borrowed(&self) -> PathRoots<'_> {
        PathRoots {
            program_data: self.program_data.as_deref(),
            user_data: self.user_data.as_deref(),
        }
    }
}

/// Resolves the default (`rete`) audit path for the current OS and process
/// environment.
///
/// This resolver is pure and has no filesystem side effects; call
/// [`ensure_default_audit_path`] to migrate legacy storage and prepare it.
pub fn default_audit_path(scope: AuditScope) -> Result<PathBuf, AuditError> {
    let platform = current_platform();
    let roots = OwnedPathRoots::for_current_environment(platform);
    resolve_audit_log_path(platform, scope, &roots.as_borrowed())
}

/// Ensures the default (`rete`) audit storage exists for an explicit platform,
/// scope and roots, running one-time legacy `airhand` -> `rete` migration when
/// needed and then preparing the storage directory and log file.
///
/// Semantics:
///
/// * New storage absent and legacy data present: migrate `audit.log` and
///   `grants.log` with [`MigrationMode::Move`] and
///   [`crate::migrate::ConflictPolicy::Fail`] using the migration helper, then
///   prepare the new directory and log. Legacy files are removed only after
///   the destination is durable and verified; legacy locks are reclaimed by
///   the helper protocol and never copied. The legacy directory itself is left
///   in place.
/// * Both new and legacy storage present: fail closed with
///   [`AuditError::MigrationConflict`] without creating or changing storage.
/// * New storage present and legacy absent: use the new path; no migration.
/// * Neither present: create fresh private storage at the new path.
/// * Corrupt legacy audit or grant ledger: fail closed before preparing the
///   new path, so no empty chain is published.
///
/// This function has no dependency on process environment variables; tests and
/// callers supply `platform`, `scope` and `roots` explicitly. It does not
/// create `grants.log`; the grant ledger is opened/validated separately.
pub fn ensure_default_audit_storage(
    platform: AuditPlatform,
    scope: AuditScope,
    roots: &PathRoots<'_>,
) -> Result<PathBuf, AuditError> {
    let log_path = resolve_audit_log_path(platform, scope, roots)?;
    let legacy_log = resolve_legacy_audit_log_path(platform, scope, roots)?;
    let options = MigrationOptions {
        mode: MigrationMode::Move,
        conflict_policy: ConflictPolicy::Fail,
        ..MigrationOptions::default()
    };
    migrate_audit_storage(&legacy_log, &log_path, &options)?;
    prepare_audit_storage(&log_path)?;
    let grants = grant_ledger_path(&log_path);
    if grants.exists() {
        enforce_file_permissions(&grants)?;
    }
    Ok(log_path)
}

/// Ensures the default (`rete`) audit storage for the current OS, scope and
/// process environment, running one-time legacy migration and preparation.
pub fn ensure_default_audit_path(scope: AuditScope) -> Result<PathBuf, AuditError> {
    let platform = current_platform();
    let roots = OwnedPathRoots::for_current_environment(platform);
    ensure_default_audit_storage(platform, scope, &roots.as_borrowed())
}

fn user_data_root(platform: AuditPlatform) -> Option<PathBuf> {
    match platform {
        AuditPlatform::Windows => std::env::var_os("APPDATA").map(PathBuf::from),
        AuditPlatform::MacOs => std::env::var_os("HOME")
            .map(PathBuf::from)
            .map(|home| home.join("Library").join("Application Support")),
        AuditPlatform::Linux => std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .map(|home| PathBuf::from(home).join(".local").join("share"))
            }),
    }
}

/// Creates the audit directory and log file if needed and enforces the frozen
/// private permissions. Returns the created log path.
///
/// This is the explicit-path preparation primitive: it never inspects or
/// migrates a legacy default path. Default-path callers use
/// [`ensure_default_audit_storage`] instead.
pub fn prepare_audit_storage(log_path: &Path) -> Result<(), AuditError> {
    let directory = log_path.parent().ok_or_else(|| {
        AuditError::Path(format!(
            "audit log path has no parent directory: {}",
            log_path.display()
        ))
    })?;
    fs::create_dir_all(directory)?;
    enforce_directory_permissions(directory)?;

    // The log file is created with private mode when absent and tightened when
    // it already exists with broader access.
    if !log_path.exists() {
        create_private_file(log_path)?;
    }
    enforce_file_permissions(log_path)?;

    // The grant ledger is prepared lazily on first use; the lock file is
    // transient. Preparing only the directory and log here keeps startup
    // side effects minimal.
    Ok(())
}

/// Creates an empty file with 0600 (Unix) or default platform creation.
pub fn create_private_file(path: &Path) -> Result<(), AuditError> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    match options.open(path) {
        Ok(file) => {
            file.sync_all()?;
            enforce_file_permissions(path)?;
            Ok(())
        }
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            enforce_file_permissions(path)?;
            Ok(())
        }
        Err(error) => Err(AuditError::Io(error)),
    }
}

/// Enforces the frozen directory mode (0700 on Unix).
pub fn enforce_directory_permissions(directory: &Path) -> Result<(), AuditError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    {
        let _ = directory;
    }
    Ok(())
}

/// Enforces the frozen file mode (0600 on Unix).
pub fn enforce_file_permissions(path: &Path) -> Result<(), AuditError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

/// Returns whether Unix mode grants no group or other access.
pub const fn mode_is_private(mode: u32) -> bool {
    mode & 0o077 == 0
}

/// Returns true when `path` currently has no group/other permission bits.
pub fn path_is_private(path: &Path) -> Result<bool, AuditError> {
    let metadata = fs::metadata(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        Ok(mode_is_private(metadata.permissions().mode()))
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_match_frozen_table() {
        let root = Path::new("/fake");
        let windows_system = resolve_audit_log_path(
            AuditPlatform::Windows,
            AuditScope::System,
            &PathRoots {
                program_data: Some(Path::new("C:/ProgramData")),
                user_data: None,
            },
        )
        .unwrap();
        assert_eq!(
            windows_system,
            PathBuf::from("C:/ProgramData/rete/audit.log")
        );

        let windows_user = resolve_audit_log_path(
            AuditPlatform::Windows,
            AuditScope::UserProfile,
            &PathRoots {
                program_data: None,
                user_data: Some(root),
            },
        )
        .unwrap();
        assert_eq!(windows_user, PathBuf::from("/fake/rete/audit.log"));

        assert_eq!(
            resolve_audit_log_path(
                AuditPlatform::MacOs,
                AuditScope::System,
                &PathRoots::default()
            )
            .unwrap(),
            PathBuf::from("/Library/Application Support/rete/audit.log")
        );
        assert_eq!(
            resolve_audit_log_path(
                AuditPlatform::MacOs,
                AuditScope::UserProfile,
                &PathRoots {
                    program_data: None,
                    user_data: Some(Path::new("/Users/x/Library/Application Support")),
                }
            )
            .unwrap(),
            PathBuf::from("/Users/x/Library/Application Support/rete/audit.log")
        );
        assert_eq!(
            resolve_audit_log_path(
                AuditPlatform::Linux,
                AuditScope::System,
                &PathRoots::default()
            )
            .unwrap(),
            PathBuf::from("/var/lib/rete/audit.log")
        );
        assert_eq!(
            resolve_audit_log_path(
                AuditPlatform::Linux,
                AuditScope::UserProfile,
                &PathRoots {
                    program_data: None,
                    user_data: Some(Path::new("/home/x/.local/share")),
                }
            )
            .unwrap(),
            PathBuf::from("/home/x/.local/share/rete/audit.log")
        );
    }

    #[test]
    fn legacy_paths_use_the_sibling_airhand_directory() {
        let program_data = resolve_legacy_audit_log_path(
            AuditPlatform::Windows,
            AuditScope::System,
            &PathRoots {
                program_data: Some(Path::new("C:/ProgramData")),
                user_data: None,
            },
        )
        .unwrap();
        assert_eq!(
            program_data,
            PathBuf::from("C:/ProgramData/airhand/audit.log")
        );

        let user = resolve_legacy_audit_log_path(
            AuditPlatform::Linux,
            AuditScope::UserProfile,
            &PathRoots {
                program_data: None,
                user_data: Some(Path::new("/home/x/.local/share")),
            },
        )
        .unwrap();
        assert_eq!(
            user,
            PathBuf::from("/home/x/.local/share/airhand/audit.log")
        );

        assert_eq!(
            resolve_legacy_audit_log_path(
                AuditPlatform::MacOs,
                AuditScope::System,
                &PathRoots::default()
            )
            .unwrap(),
            PathBuf::from("/Library/Application Support/airhand/audit.log")
        );
        assert_eq!(
            resolve_legacy_audit_log_path(
                AuditPlatform::Linux,
                AuditScope::System,
                &PathRoots::default()
            )
            .unwrap(),
            PathBuf::from("/var/lib/airhand/audit.log")
        );
    }

    #[test]
    fn missing_roots_are_errors() {
        assert!(matches!(
            resolve_audit_log_path(
                AuditPlatform::Windows,
                AuditScope::System,
                &PathRoots::default()
            ),
            Err(AuditError::Path(_))
        ));
        assert!(matches!(
            resolve_audit_log_path(
                AuditPlatform::Linux,
                AuditScope::UserProfile,
                &PathRoots::default()
            ),
            Err(AuditError::Path(_))
        ));
        // macOS and Linux system paths are fixed and need no roots.
        assert!(
            resolve_audit_log_path(
                AuditPlatform::Linux,
                AuditScope::System,
                &PathRoots::default()
            )
            .is_ok()
        );
    }

    #[test]
    fn permission_spec_matches_frozen_scopes() {
        assert_eq!(
            permission_spec(AuditScope::System),
            PermissionSpec {
                directory_mode: 0o700,
                file_mode: 0o600,
                windows_access: WindowsAccess::SystemAndAdministratorsOnly,
            }
        );
        assert_eq!(
            permission_spec(AuditScope::UserProfile),
            PermissionSpec {
                directory_mode: 0o700,
                file_mode: 0o600,
                windows_access: WindowsAccess::CurrentUserOnly,
            }
        );
        assert!(mode_is_private(0o600));
        assert!(!mode_is_private(0o640));
        assert!(!mode_is_private(0o604));
    }

    #[test]
    fn sibling_paths_are_fixed_names() {
        let log = Path::new("/tmp/example/audit.log");
        assert_eq!(
            audit_lock_path(log),
            PathBuf::from("/tmp/example/audit.lock")
        );
        assert_eq!(
            grant_ledger_path(log),
            PathBuf::from("/tmp/example/grants.log")
        );
    }
}
