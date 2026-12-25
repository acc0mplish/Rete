//! Local fixture CLI (`airhand-entitlement-tool`) sign/verify round trip.

use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};

static COUNTER: AtomicU64 = AtomicU64::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new(name: &str) -> Self {
        let id = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "airhand-entitlement-tool-{}-{name}-{id}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn tool() -> Command {
    Command::new(env!("CARGO_BIN_EXE_airhand-entitlement-tool"))
}

fn run_ok(args: &[&str]) -> String {
    let output = tool().args(args).output().unwrap();
    assert!(
        output.status.success(),
        "tool failed: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn key_fields(args: &[&str]) -> (String, String) {
    let stdout = run_ok(args);
    let public_key = stdout
        .lines()
        .find_map(|line| line.strip_prefix("public_key "))
        .unwrap()
        .to_owned();
    let key_id = stdout
        .lines()
        .find_map(|line| line.strip_prefix("key_id "))
        .unwrap()
        .to_owned();
    (public_key, key_id)
}

#[test]
fn cli_signs_and_verifies_tokens_offline() {
    let temp = TempDir::new("roundtrip");
    let token_path = temp.0.join("acme-token.cbor");
    let seed = "42".repeat(32);
    let other_seed = "24".repeat(32);
    let (public_key, key_id) = key_fields(&["key-id", "--seed", &seed]);
    let (other_public, other_key_id) = key_fields(&["key-id", "--seed", &other_seed]);
    assert_ne!(key_id, other_key_id);
    assert_eq!(public_key.len(), 64);
    assert_eq!(key_id.len(), 32);

    let org_id = "aa".repeat(16);
    let other_org = "cc".repeat(16);
    let device_id = "bb".repeat(16);

    run_ok(&[
        "sign",
        "--seed",
        &seed,
        "--target",
        "org",
        "--target-id",
        &org_id,
        "--issued",
        "900",
        "--expires",
        "1100",
        "--out",
        token_path.to_str().unwrap(),
    ]);
    let token_bytes = fs::read(&token_path).unwrap();
    assert_eq!(token_bytes[0], 0x87, "canonical CBOR array(7) token file");

    let issuer = format!("{key_id}:{public_key}");
    let out = run_ok(&[
        "verify",
        "--token",
        token_path.to_str().unwrap(),
        "--now",
        "1000",
        "--org-id",
        &org_id,
        "--device-id",
        &device_id,
        "--issuer",
        &issuer,
    ]);
    assert!(out.contains("entitlement: valid"), "stdout: {out}");

    let out = run_ok(&[
        "verify",
        "--token",
        token_path.to_str().unwrap(),
        "--now",
        "1200",
        "--org-id",
        &org_id,
        "--device-id",
        &device_id,
        "--issuer",
        &issuer,
    ]);
    assert!(out.contains("entitlement: expired"), "stdout: {out}");

    let out = run_ok(&[
        "verify",
        "--token",
        token_path.to_str().unwrap(),
        "--now",
        "1000",
        "--org-id",
        &other_org,
        "--issuer",
        &issuer,
    ]);
    assert!(out.contains("entitlement: absent"), "stdout: {out}");
    assert!(out.contains("reason: target_mismatch"), "stdout: {out}");

    let other_issuer = format!("{other_key_id}:{other_public}");
    let out = run_ok(&[
        "verify",
        "--token",
        token_path.to_str().unwrap(),
        "--now",
        "1000",
        "--org-id",
        &org_id,
        "--issuer",
        &other_issuer,
    ]);
    assert!(out.contains("reason: unknown_issuer"), "stdout: {out}");
}

#[test]
fn cli_device_target_and_usage_errors() {
    let temp = TempDir::new("device");
    let token_path = temp.0.join("device.cbor");
    let seed = "42".repeat(32);
    let (public_key, key_id) = key_fields(&["key-id", "--seed", &seed]);
    let device_id = "bb".repeat(16);

    run_ok(&[
        "sign",
        "--seed",
        &seed,
        "--target",
        "device",
        "--target-id",
        &device_id,
        "--issued",
        "900",
        "--expires",
        "1100",
        "--out",
        token_path.to_str().unwrap(),
    ]);
    let issuer = format!("{key_id}:{public_key}");
    let out = run_ok(&[
        "verify",
        "--token",
        token_path.to_str().unwrap(),
        "--now",
        "1000",
        "--device-id",
        &device_id,
        "--issuer",
        &issuer,
    ]);
    assert!(out.contains("entitlement: valid"), "stdout: {out}");

    let out = run_ok(&[
        "verify",
        "--token",
        token_path.to_str().unwrap(),
        "--now",
        "1000",
        "--org-id",
        &"aa".repeat(16),
        "--issuer",
        &issuer,
    ]);
    assert!(out.contains("reason: target_mismatch"), "stdout: {out}");

    // Missing issuer is a usage error.
    let output = tool()
        .args([
            "verify",
            "--token",
            token_path.to_str().unwrap(),
            "--now",
            "1000",
            "--device-id",
            &device_id,
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("--issuer"));

    // Unsupported grant is rejected by the fixture signer.
    let output = tool()
        .args([
            "sign",
            "--seed",
            &seed,
            "--grant",
            "ui.other",
            "--target",
            "device",
            "--target-id",
            &device_id,
            "--issued",
            "900",
            "--expires",
            "1100",
            "--out",
            token_path.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("ui.branding"));

    // A typo in a flag is a usage error instead of silently changing behavior.
    let output = tool()
        .args([
            "verify",
            "--token",
            token_path.to_str().unwrap(),
            "--now",
            "1000",
            "--device-idd",
            &device_id,
            "--issuer",
            &issuer,
        ])
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(String::from_utf8_lossy(&output.stderr).contains("unknown flag --device-idd"));
}
