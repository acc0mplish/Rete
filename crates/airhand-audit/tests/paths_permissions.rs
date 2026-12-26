//! Path and permission rule tests using temporary directories only.

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use airhand_audit::paths::{
    AuditPlatform, AuditScope, PathRoots, WindowsAccess, mode_is_private, path_is_private,
    permission_spec, prepare_audit_storage, resolve_audit_log_path, resolve_legacy_audit_log_path,
};
use airhand_audit::{audit_lock_path, grant_ledger_path};
use common::TempDir;

#[test]
fn prepare_storage_creates_private_directory_and_file_in_temp_tree() {
    let temp = TempDir::new("prepare");
    let log_path = temp.join("nested").join("rete").join("audit.log");
    prepare_audit_storage(&log_path).unwrap();
    let directory = log_path.parent().unwrap();
    assert!(directory.is_dir());
    assert!(log_path.is_file());
    assert_eq!(
        directory.metadata().unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        log_path.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
    assert!(path_is_private(directory).unwrap());
    assert!(path_is_private(&log_path).unwrap());
    assert!(mode_is_private(0o600));
    assert!(mode_is_private(0o700));
    assert!(!mode_is_private(0o610));
    assert!(!mode_is_private(0o601));
    assert!(!mode_is_private(0o750));
}

#[test]
fn prepare_storage_is_idempotent_and_tightens_broad_existing_modes() {
    let temp = TempDir::new("tighten");
    fs::set_permissions(temp.path(), fs::Permissions::from_mode(0o777)).unwrap();
    let log_path = temp.audit_log();
    fs::write(&log_path, []).unwrap();
    fs::set_permissions(&log_path, fs::Permissions::from_mode(0o666)).unwrap();

    prepare_audit_storage(&log_path).unwrap();
    assert_eq!(
        temp.path().metadata().unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        log_path.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );

    prepare_audit_storage(&log_path).unwrap();
    assert_eq!(
        temp.path().metadata().unwrap().permissions().mode() & 0o777,
        0o700
    );
    assert_eq!(
        log_path.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[test]
fn resolved_paths_for_every_platform_scope_and_sibling_files() {
    let temp = TempDir::new("resolve");
    let program_data = temp.join("ProgramData");
    let user_data = temp.join("UserData");
    let roots = PathRoots {
        program_data: Some(&program_data),
        user_data: Some(&user_data),
    };

    let cases = [
        (
            AuditPlatform::Windows,
            AuditScope::System,
            program_data.join("rete").join("audit.log"),
            program_data.join("airhand").join("audit.log"),
        ),
        (
            AuditPlatform::Windows,
            AuditScope::UserProfile,
            user_data.join("rete").join("audit.log"),
            user_data.join("airhand").join("audit.log"),
        ),
        (
            AuditPlatform::MacOs,
            AuditScope::System,
            PathBuf::from("/Library/Application Support/rete/audit.log"),
            PathBuf::from("/Library/Application Support/airhand/audit.log"),
        ),
        (
            AuditPlatform::MacOs,
            AuditScope::UserProfile,
            user_data.join("rete").join("audit.log"),
            user_data.join("airhand").join("audit.log"),
        ),
        (
            AuditPlatform::Linux,
            AuditScope::System,
            PathBuf::from("/var/lib/rete/audit.log"),
            PathBuf::from("/var/lib/airhand/audit.log"),
        ),
        (
            AuditPlatform::Linux,
            AuditScope::UserProfile,
            user_data.join("rete").join("audit.log"),
            user_data.join("airhand").join("audit.log"),
        ),
    ];
    for (platform, scope, expected, expected_legacy) in cases {
        let actual = resolve_audit_log_path(platform, scope, &roots).unwrap();
        assert_eq!(actual, expected, "{platform:?}/{scope:?}");
        assert_eq!(
            resolve_legacy_audit_log_path(platform, scope, &roots).unwrap(),
            expected_legacy,
            "legacy {platform:?}/{scope:?}"
        );
        assert_eq!(
            audit_lock_path(&actual),
            actual.with_file_name("audit.lock")
        );
        assert_eq!(
            grant_ledger_path(&actual),
            actual.with_file_name("grants.log")
        );
        let spec = permission_spec(scope);
        assert_eq!(spec.directory_mode, 0o700);
        assert_eq!(spec.file_mode, 0o600);
        assert_eq!(
            spec.windows_access,
            match scope {
                AuditScope::System => WindowsAccess::SystemAndAdministratorsOnly,
                AuditScope::UserProfile => WindowsAccess::CurrentUserOnly,
            }
        );
    }
}

#[test]
fn default_path_uses_frozen_rete_system_and_user_locations_on_this_platform() {
    let system = airhand_audit::default_audit_path(AuditScope::System).unwrap();
    #[cfg(target_os = "macos")]
    assert_eq!(
        system,
        Path::new("/Library/Application Support/rete/audit.log")
    );
    #[cfg(target_os = "linux")]
    assert_eq!(system, Path::new("/var/lib/rete/audit.log"));
    #[cfg(target_os = "windows")]
    {
        assert!(system.ends_with("rete\\audit.log") || system.ends_with("rete/audit.log"));
        assert!(
            system
                .to_string_lossy()
                .to_lowercase()
                .contains("programdata")
        );
    }

    let user = airhand_audit::default_audit_path(AuditScope::UserProfile).unwrap();
    assert_eq!(user.file_name().unwrap(), "audit.log");
    assert_eq!(user.parent().unwrap().file_name().unwrap(), "rete");
    #[cfg(target_os = "macos")]
    assert!(
        user.to_string_lossy()
            .contains("Library/Application Support/rete/audit.log")
    );
    #[cfg(target_os = "linux")]
    assert!(
        user.to_string_lossy()
            .contains(".local/share/rete/audit.log")
            || user.to_string_lossy().contains("rete/audit.log")
    );
}

#[test]
fn explicit_prepare_path_does_not_migrate_legacy_sibling_storage() {
    let temp = TempDir::new("explicit");
    let legacy_airhand = temp.join("airhand");
    let legacy_log = legacy_airhand.join("audit.log");
    fs::create_dir_all(&legacy_airhand).unwrap();
    fs::write(&legacy_log, b"legacy-bytes").unwrap();
    fs::write(legacy_airhand.join("grants.log"), b"legacy-grants").unwrap();

    let explicit_dir = temp.join("custom");
    let explicit_log = explicit_dir.join("audit.log");
    prepare_audit_storage(&explicit_log).unwrap();

    assert!(explicit_log.is_file());
    assert_eq!(fs::read(&explicit_log).unwrap(), b"");
    assert_eq!(fs::read(&legacy_log).unwrap(), b"legacy-bytes");
    assert_eq!(
        fs::read(legacy_airhand.join("grants.log")).unwrap(),
        b"legacy-grants"
    );
    assert!(!temp.join("rete").exists());
}
