use std::env;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use semver::Version;
use tempfile::{Builder, TempDir};

use super::{OLD, Swap};

#[path = "macos_profile_fixture.rs"]
mod fixture;

#[path = "macos_report_tests.rs"]
mod macos_report_tests;

const PROFILES: [&str; 3] = ["agent", "controller", "full"];
const RUNNING: &str = "0.5.7";
const FIRST: &str = "0.5.8-local.1";
const FIXED: &str = "0.5.8-local.2";
const SCHEDULE_FAILURE: &str = "synthetic restart scheduling failure";
const PLIST: &str = "Contents/Info.plist";
const TAMPER: &[u8] = b"\n<!-- synthetic backup modification -->\n";

fn workspace() -> TempDir {
    let root = PathBuf::from(env::var_os("TMPDIR").expect("TMPDIR must be set"));
    assert!(root.is_absolute(), "TMPDIR must be absolute");
    Builder::new()
        .prefix("rete-profile-swap-")
        .tempdir_in(root)
        .expect("create private app workspace under TMPDIR")
}

fn stage_swap(app: &Path, tag: &str, profile: &str, version: &str) -> Swap {
    let swap = Swap::new(app, tag).expect("create swap workspace");
    fixture::stage(&swap.staged(), profile, version);
    swap
}

#[test]
#[ignore = "requires private macOS profile binaries and verified fixture index"]
fn schedule_failure_restores_original_then_fixed_upgrade_promotes() {
    for profile in PROFILES {
        verified_recovery_builds(profile);
    }
}

fn verified_recovery_builds(profile: &str) -> [serde_json::Value; 3] {
    let temp = workspace();
    let app = temp.path().join("Rete.app");
    fixture::stage(&app, profile, RUNNING);
    let baseline = fixture::assert_app(&app, profile, RUNNING);

    let first = stage_swap(&app, "first", profile, FIRST);
    let error = first
        .verify(Version::parse(FIRST).unwrap())
        .expect("verify first upgrade")
        .install(|| Err(SCHEDULE_FAILURE.into()))
        .expect_err("scheduling must fail");
    assert!(error.starts_with(SCHEDULE_FAILURE), "{profile}: {error}");
    assert!(error.contains("previous app restored"), "{profile}: {error}");
    let restored = fixture::assert_app(&app, profile, RUNNING);

    let fixed = stage_swap(&app, "fixed", profile, FIXED);
    let mut scheduled = false;
    fixed
        .verify(Version::parse(FIXED).unwrap())
        .expect("verify fixed upgrade")
        .install(|| {
            scheduled = true;
            Ok(())
        })
        .expect("install fixed upgrade");
    assert!(scheduled, "{profile}: fixed upgrade skipped scheduling");
    let fixed = fixture::assert_app(&app, profile, FIXED);
    [baseline, restored, fixed]
}

#[test]
#[ignore = "requires private macOS profile binaries and verified fixture index"]
fn schedule_failure_blocks_restore_of_modified_backup() {
    let attempts = PROFILES.map(|profile| {
        let temp = workspace();
        let app = temp.path().join("Rete.app");
        fixture::stage(&app, profile, RUNNING);

        let tag = "tampered-backup";
        let swap = stage_swap(&app, tag, profile, FIRST);
        let staged = swap.staged();
        let backup = staged.parent().unwrap().join(format!("{OLD}{tag}.app"));
        let backup_plist = backup.join(PLIST);
        let mut expected = fs::read(app.join(PLIST)).expect("read original app metadata");
        expected.extend_from_slice(TAMPER);
        let error = swap
            .verify(Version::parse(FIRST).unwrap())
            .expect("verify upgrade before backup modification")
            .install(|| {
                OpenOptions::new()
                    .append(true)
                    .open(&backup_plist)
                    .expect("open backup metadata in place")
                    .write_all(TAMPER)
                    .expect("append to backup metadata in place");
                Err(SCHEDULE_FAILURE.into())
            })
            .expect_err("scheduling must fail");
        (profile, temp, app, backup_plist, expected, error)
    });

    for (profile, _temp, app, backup_plist, expected, error) in attempts {
        assert!(error.starts_with(SCHEDULE_FAILURE), "{profile}: {error}");
        assert!(!error.contains("previous app restored"), "{profile}: {error}");
        fixture::assert_app(&app, profile, FIRST);
        assert_eq!(
            fs::read(backup_plist).expect("modified backup must be retained"),
            expected,
            "{profile}: retained backup metadata changed"
        );
    }
}

#[test]
#[ignore = "requires private macOS profile binaries and verified fixture index"]
fn verify_rejects_staged_app_with_wrong_version_before_promotion() {
    for profile in PROFILES {
        let temp = workspace();
        let app = temp.path().join("Rete.app");
        fixture::stage(&app, profile, RUNNING);

        let swap = stage_swap(&app, "wrong-version", profile, FIRST);
        let error = swap
            .verify(Version::parse(FIXED).unwrap())
            .err()
            .expect("staged app with wrong version must be rejected");
        assert!(error.contains("update version changed"), "{profile}: {error}");
        fixture::assert_app(&app, profile, RUNNING);
        fixture::assert_app(&swap.staged(), profile, FIRST);
    }
}
