use std::{env, fs, path::PathBuf};

use semver::Version;
use tempfile::Builder;

use super::{OLD, Swap, identity};

#[path = "macos_profile_fixture.rs"]
mod fixture;

#[test]
#[ignore = "requires private macOS profile binaries and verified fixture index"]
fn schedule_failure_rejects_signed_backup_from_another_profile() {
    const RUNNING: &str = "0.5.7";
    const INCOMING: &str = "0.5.8-local.1";
    const TAG: &str = "alternate-backup";
    const SCHEDULE_FAILURE: &str = "synthetic restart scheduling failure";

    let root = PathBuf::from(env::var_os("TMPDIR").expect("TMPDIR must be set"));
    assert!(root.is_absolute(), "TMPDIR must be absolute");
    let temp = Builder::new()
        .prefix("rete-backup-swap-")
        .tempdir_in(root)
        .expect("create private app workspace under TMPDIR");
    let app = temp.path().join("Rete.app");
    let alternate = temp.path().join("Alternate.app");
    fixture::stage(&app, "agent", RUNNING);
    fixture::stage(&alternate, "controller", RUNNING);
    let original_id = identity(&app).expect("identify original app directory");

    let swap = Swap::new(&app, TAG).expect("create swap workspace");
    let staged = swap.staged();
    fixture::stage(&staged, "agent", INCOMING);
    let incoming_id = identity(&staged).expect("identify incoming app directory");
    let backup = staged.parent().unwrap().join(format!("{OLD}{TAG}.app"));
    let backup_contents = backup.join("Contents");
    let alternate_contents = alternate.join("Contents");
    let held_contents = temp.path().join("HeldContents");

    let error = swap
        .verify(Version::parse(INCOMING).unwrap())
        .expect("verify incoming agent")
        .install(|| {
            assert_eq!(identity(&app).unwrap(), incoming_id);
            assert_eq!(identity(&backup).unwrap(), original_id);
            fs::rename(&backup_contents, &held_contents).expect("hold original signed Contents");
            fs::rename(&alternate_contents, &backup_contents)
                .expect("move alternate signed Contents into backup");
            fs::rename(&held_contents, &alternate_contents)
                .expect("move original signed Contents into alternate bundle");
            assert_eq!(identity(&backup).unwrap(), original_id);
            // This also performs strict codesign verification before recovery starts.
            fixture::assert_app(&backup, "controller", RUNNING);
            Err(SCHEDULE_FAILURE.into())
        })
        .expect_err("scheduling must fail");

    assert!(error.starts_with(SCHEDULE_FAILURE), "{error}");
    assert!(error.contains("recovery failed:"), "{error}");
    assert!(!error.contains("previous app restored"), "{error}");
    assert_eq!(identity(&app).unwrap(), incoming_id);
    fixture::assert_app(&app, "agent", INCOMING);
    assert_eq!(identity(&backup).unwrap(), original_id);
    fixture::assert_app(&backup, "controller", RUNNING);
}
