use serde_json::json;

use super::{PROFILES, verified_recovery_builds};

#[test]
#[ignore = "requires private macOS profile binaries and verified fixture index"]
fn reports_verified_swap_builds() {
    let mut records = Vec::with_capacity(9);
    for profile in PROFILES {
        let builds = verified_recovery_builds(profile);
        for (phase, desktop_build) in ["baseline", "restored", "fixed"].into_iter().zip(builds) {
            assert_eq!(desktop_build.as_object().unwrap().len(), 6);
            assert_eq!(desktop_build["terminalExcluded"], false);
            assert_eq!(desktop_build["microphoneExcluded"], false);
            records.push(json!({ "phase": phase, "desktopBuild": desktop_build }));
        }
    }
    assert_eq!(records.len(), 9);
    let report = json!({ "schemaVersion": 1, "records": records });
    println!("RETE_MAC_RECOVERY {report}");
}
