//! Path and permission rule tests using temporary directories only.

mod common;

use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

use common::TempDir;
use rete_audit::paths::{
    AuditPlatform, AuditScope, PathRoots, WindowsAccess, ensure_default_audit_storage,
    mode_is_private, path_is_private, permission_spec, prepare_audit_storage,
    resolve_audit_log_path,
};
use rete_audit::{audit_lock_path, grant_ledger_path};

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
        ),
        (
            AuditPlatform::Windows,
            AuditScope::UserProfile,
            user_data.join("rete").join("audit.log"),
        ),
        (
            AuditPlatform::MacOs,
            AuditScope::System,
            PathBuf::from("/Library/Application Support/rete/audit.log"),
        ),
        (
            AuditPlatform::MacOs,
            AuditScope::UserProfile,
            user_data.join("rete").join("audit.log"),
        ),
        (
            AuditPlatform::Linux,
            AuditScope::System,
            PathBuf::from("/var/lib/rete/audit.log"),
        ),
        (
            AuditPlatform::Linux,
            AuditScope::UserProfile,
            user_data.join("rete").join("audit.log"),
        ),
    ];
    for (platform, scope, expected) in cases {
        let actual = resolve_audit_log_path(platform, scope, &roots).unwrap();
        assert_eq!(actual, expected, "{platform:?}/{scope:?}");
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
    let system = rete_audit::default_audit_path(AuditScope::System).unwrap();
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

    let user = rete_audit::default_audit_path(AuditScope::UserProfile).unwrap();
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
fn explicit_prepare_path_creates_only_explicit_storage() {
    let temp = TempDir::new("explicit");
    let existing_dir = temp.join("existing");
    let existing_log = existing_dir.join("audit.log");
    fs::create_dir_all(&existing_dir).unwrap();
    fs::write(&existing_log, b"existing-bytes").unwrap();
    fs::write(existing_dir.join("grants.log"), b"existing-grants").unwrap();

    let explicit_dir = temp.join("custom");
    let explicit_log = explicit_dir.join("audit.log");
    prepare_audit_storage(&explicit_log).unwrap();

    assert!(explicit_log.is_file());
    assert_eq!(fs::read(&explicit_log).unwrap(), b"");
    assert_eq!(fs::read(&existing_log).unwrap(), b"existing-bytes");
    assert_eq!(
        fs::read(existing_dir.join("grants.log")).unwrap(),
        b"existing-grants"
    );
    assert!(!temp.join("rete").exists());
}

#[test]
fn ensure_default_audit_storage_prepares_rete_path_for_every_platform_scope() {
    for platform in [
        AuditPlatform::Windows,
        AuditPlatform::MacOs,
        AuditPlatform::Linux,
    ] {
        let temp = TempDir::new("default-storage");
        let roots = PathRoots {
            program_data: None,
            user_data: Some(temp.path()),
        };
        let log_path =
            ensure_default_audit_storage(platform, AuditScope::UserProfile, &roots).unwrap();
        assert_eq!(log_path, temp.path().join("rete").join("audit.log"));
        assert_eq!(fs::read(&log_path).unwrap(), b"");
        assert_eq!(
            log_path
                .parent()
                .unwrap()
                .metadata()
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            log_path.metadata().unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    // Windows system scope resolves under %ProgramData%\rete.
    let temp = TempDir::new("default-programdata");
    let roots = PathRoots {
        program_data: Some(temp.path()),
        user_data: None,
    };
    let system_log =
        ensure_default_audit_storage(AuditPlatform::Windows, AuditScope::System, &roots).unwrap();
    assert_eq!(system_log, temp.path().join("rete").join("audit.log"));
    assert!(system_log.is_file());
}
