use super::audit_tags::{ActionTag, OutcomeTag, ProviderTag};
use super::*;
use std::os::unix::fs::PermissionsExt;

fn write_policy(dir: &tempfile::TempDir, bytes: &[u8]) -> std::path::PathBuf {
    let path = dir.path().join("policy.json");
    fs::write(&path, bytes).expect("write policy");
    fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).expect("chmod policy");
    path
}

fn owner_uid(path: &Path) -> u32 {
    fs::metadata(path).expect("metadata").uid()
}

#[test]
fn missing_policy_is_personal_mode() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("absent.json");
    assert_eq!(load_policy(&path, 0), Err(PolicyError::Missing));
    assert!(decide(&path, 0, "onePassword"));
    assert!(decide(&path, 0, "onePassword"));
    assert!(decide(&path, 0, "bitwarden"));
    assert!(!decide(&path, 0, "unknown"));
    assert!(!decide(&path, 0, "one_password"));
}

#[test]
fn valid_policy_honours_each_boolean() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_policy(
        &dir,
        br#"{"version":1,"revision":7,"onePassword":true,"bitwarden":false}"#,
    );
    let uid = owner_uid(&path);
    assert_eq!(
        load_policy(&path, uid),
        Ok(Policy {
            one_password: true,
            bitwarden: false,
        })
    );
    assert!(decide(&path, uid, "onePassword"));
    assert!(!decide(&path, uid, "bitwarden"));
    assert!(!decide(&path, uid, "unknown"));
    assert!(!decide(&path, uid, "one_password"));

    let other = write_policy(
        &dir,
        br#"{"version":1,"revision":1,"onePassword":false,"bitwarden":true}"#,
    );
    assert!(!decide(&other, uid, "onePassword"));
    assert!(decide(&other, uid, "bitwarden"));
}

#[test]
fn both_false_denies_both() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_policy(
        &dir,
        br#"{"version":1,"revision":1,"onePassword":false,"bitwarden":false}"#,
    );
    let uid = owner_uid(&path);
    assert!(!decide(&path, uid, "onePassword"));
    assert!(!decide(&path, uid, "bitwarden"));
}

#[test]
fn malformed_documents_deny_both() {
    let dir = tempfile::tempdir().unwrap();
    let cases: &[&[u8]] = &[
        b"",
        b"not json",
        b"[]",
        b"null",
        br#"{"version":1,"revision":1,"onePassword":true}"#,
        br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":true,"extra":1}"#,
        br#"{"version":2,"revision":1,"onePassword":true,"bitwarden":true}"#,
        br#"{"version":1,"revision":0,"onePassword":true,"bitwarden":true}"#,
        br#"{"version":1,"revision":-1,"onePassword":true,"bitwarden":true}"#,
        br#"{"version":1,"revision":1.5,"onePassword":true,"bitwarden":true}"#,
        br#"{"version":1,"revision":"1","onePassword":true,"bitwarden":true}"#,
        br#"{"version":1,"revision":1,"onePassword":1,"bitwarden":true}"#,
        br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":null}"#,
        br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":true} trailing"#,
        br#"{"version":1,"revision":1,"onePassword":true,"onePassword":false,"bitwarden":true}"#,
        br#"{"revision":1,"onePassword":true,"bitwarden":true}"#,
    ];
    for bytes in cases {
        let path = write_policy(&dir, bytes);
        let uid = owner_uid(&path);
        assert_eq!(
            load_policy(&path, uid),
            Err(PolicyError::Invalid),
            "case: {}",
            String::from_utf8_lossy(bytes)
        );
        assert!(!decide(&path, uid, "onePassword"));
        assert!(!decide(&path, uid, "bitwarden"));
    }
}

#[test]
fn non_root_owned_is_invalid() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_policy(
        &dir,
        br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":true}"#,
    );
    let uid = owner_uid(&path);
    assert_eq!(
        load_policy(&path, uid.wrapping_add(1)),
        Err(PolicyError::Invalid)
    );
    assert!(!decide(&path, uid.wrapping_add(1), "onePassword"));
}

#[test]
fn group_or_world_writable_is_invalid() {
    let dir = tempfile::tempdir().unwrap();
    let path = write_policy(
        &dir,
        br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":true}"#,
    );
    let uid = owner_uid(&path);
    for mode in [0o664, 0o666, 0o646, 0o602] {
        fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(mode)).unwrap();
        assert_eq!(
            load_policy(&path, uid),
            Err(PolicyError::Invalid),
            "mode {mode:o}"
        );
        assert!(!decide(&path, uid, "onePassword"));
    }
    fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
    assert!(decide(&path, uid, "onePassword"));
}

#[test]
fn symlink_is_invalid() {
    let dir = tempfile::tempdir().unwrap();
    let target = write_policy(
        &dir,
        br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":true}"#,
    );
    let link = dir.path().join("link.json");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    let uid = owner_uid(&target);
    assert_eq!(load_policy(&link, uid), Err(PolicyError::Invalid));
    assert!(!decide(&link, uid, "onePassword"));
}

#[test]
fn directory_is_invalid() {
    let dir = tempfile::tempdir().unwrap();
    let sub = dir.path().join("sub");
    fs::create_dir(&sub).unwrap();
    let uid = owner_uid(&sub);
    assert_eq!(load_policy(&sub, uid), Err(PolicyError::Invalid));
    assert!(!decide(&sub, uid, "bitwarden"));
}

#[test]
fn oversized_document_is_invalid() {
    let dir = tempfile::tempdir().unwrap();
    let mut bytes = br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":true}"#.to_vec();
    while bytes.len() as u64 <= MAX_POLICY_BYTES {
        bytes.push(b' ');
    }
    let path = write_policy(&dir, &bytes);
    let uid = owner_uid(&path);
    assert_eq!(load_policy(&path, uid), Err(PolicyError::Invalid));
    assert!(!decide(&path, uid, "onePassword"));
}

#[test]
fn exact_bound_is_accepted() {
    let dir = tempfile::tempdir().unwrap();
    let mut bytes = br#"{"version":1,"revision":1,"onePassword":true,"bitwarden":true}"#.to_vec();
    while (bytes.len() as u64) < MAX_POLICY_BYTES {
        bytes.push(b' ');
    }
    let path = write_policy(&dir, &bytes);
    let uid = owner_uid(&path);
    assert!(decide(&path, uid, "onePassword"));
    assert!(decide(&path, uid, "bitwarden"));
}

#[test]
fn audit_tags_are_closed() {
    assert_eq!(
        ProviderTag::from_input("onePassword"),
        ProviderTag::OnePassword
    );
    assert_eq!(ProviderTag::from_input("bitwarden"), ProviderTag::Bitwarden);
    assert_eq!(
        ProviderTag::from_input("/Users/alice/secret"),
        ProviderTag::Other
    );
    assert_eq!(ActionTag::from_input("pair"), ActionTag::Pair);
    assert_eq!(ActionTag::from_input("item-123"), ActionTag::Other);
    assert_eq!(OutcomeTag::from_input("ok"), OutcomeTag::Ok);
    assert_eq!(OutcomeTag::from_input("canceled"), OutcomeTag::Cancelled);
    assert_eq!(OutcomeTag::from_input("secret-token"), OutcomeTag::Other);
    audit("onePassword", "pair", "ok");
    audit("unexpected", "unexpected", "unexpected");
}
